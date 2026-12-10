import {
  type BrainProposal,
  brainBranchName,
  brainWorkspaceId,
  type EntryKind,
  type Learning,
  type LearningInput,
  LearningSchema,
  type Project,
  type TaskState,
  WAITING_ENTRY_STATUSES,
  type Workspace,
} from "@apptoria/core";
import { brainWriterPolicy, guardFor } from "@apptoria/hooks";
import { brainWriterCall, validateBrainWriterOutput } from "@apptoria/machines";
import {
  brainRoots,
  brainTools,
  type Ctx,
  event,
  finishStep,
  gate,
  loadProject,
  moveTask,
  runStep,
} from "../context.js";
import { recordStepFailure } from "../failure-note.js";
import { trimSnapshot } from "../learning/brain-view.js";
import { collectLearningInput, learningSignals, relatedEntries } from "../learning/collect.js";
import { buildProposal } from "../learning/proposal.js";
import { type LearningSwitches, learningSwitches } from "../learning/switches.js";
import { recordPreviewFailures } from "../preview/cleanup.js";
import { releaseAndPromote } from "../turns/promote.js";
import { applyBrainChange, readProposal, writeProposal } from "./merge.js";
import { paths } from "./paths.js";
import type { Outcome } from "./types.js";

/** The note of `merged -> learning` (milestone 5 design 6.5). */
export const MERGED_NOTE = "Recording what was learned";

/** The task note when nothing was recorded and nothing waits. */
export const NOTHING_TO_RECORD = "Merged; nothing to record";

/** The command prefix named in notes; the CLI prints its own hints. */
const PREFIX = "apptoria";

/**
 * merged (milestone 3 design section 7, step 6): the merge itself happened under `approve` or
 * `automerge`. Moves on to the learning step.
 */
export async function handleMerged(ctx: Ctx): Promise<Outcome> {
  // Milestone 7 design 5.5: the files are free; the next task in line starts. Never fails here.
  await releaseAndPromote(ctx, "merged");
  await moveTask(ctx, "merged", "learning", MERGED_NOTE);
  return "continue";
}

/**
 * learning (milestone 5 design 6.5), re-entrant: records what the task settled and what failed,
 * then `learning -> done`. Never blocks: a failed writer, a refused apply, or a skipped step
 * ends `done` with the reason in the note. At the daily cap the task waits here until midnight.
 */
export async function handleLearning(ctx: Ctx): Promise<Outcome> {
  const run = await runLearning(ctx, { mode: "step" });
  if (run.kind === "park") return "park";
  await moveTask(ctx, "learning", "done", run.learning.note);
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `Done: merged. ${run.learning.note}`,
  });
  return "park";
}

/** Thrown by `apptoria brain learn` when the step cannot run now (no budget, the daily cap). */
export class LearnRefusedError extends Error {
  constructor(
    message: string,
    readonly reason: "budget" | "daily_cap",
  ) {
    super(message);
    this.name = "LearnRefusedError";
  }
}

export type LearningRun = { kind: "park" } | { kind: "done"; learning: Learning };

/** `07-learning/learning.json` when it parses. */
export async function readLearning(ctx: Ctx): Promise<Learning | undefined> {
  const parsed = LearningSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, paths.learning));
  return parsed.success ? parsed.data : undefined;
}

/** Outcomes `apptoria brain learn` runs the step again for (design 6.5). */
export const RELEARN_STATUSES: readonly Learning["status"][] = [
  "failed",
  "skipped_budget",
  "skipped_pending_limit",
];

const KIND_WORDS: Record<EntryKind, [string, string]> = {
  decision: ["decision", "decisions"],
  lesson: ["lesson", "lessons"],
  glossary_term: ["glossary term", "glossary terms"],
  convention: ["convention", "conventions"],
};
const KIND_ORDER: EntryKind[] = ["lesson", "glossary_term", "decision", "convention"];

function countsText(counts: Map<EntryKind, number>): { text: string; total: number } {
  const parts: string[] = [];
  let total = 0;
  for (const kind of KIND_ORDER) {
    const n = counts.get(kind) ?? 0;
    if (n === 0) continue;
    total += n;
    const [one, many] = KIND_WORDS[kind];
    parts.push(`${n} ${n === 1 ? one : many}`);
  }
  const text =
    parts.length <= 1
      ? (parts[0] ?? "")
      : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1) as string}`;
  return { text, total };
}

/**
 * The note of a finished learning step (design 6.5 step 10): what was recorded and what waits,
 * for example `Merged; recorded 1 lesson; 1 decision waits for your approval: apptoria brain show
 * T-0001`.
 */
export function learningNote(taskId: string, proposal: BrainProposal | undefined): string {
  const applied = new Map<EntryKind, number>();
  const waiting = new Map<EntryKind, number>();
  for (const e of proposal?.entries ?? []) {
    const bucket =
      e.status === "applied"
        ? applied
        : WAITING_ENTRY_STATUSES.includes(e.status)
          ? waiting
          : undefined;
    bucket?.set(e.kind, (bucket.get(e.kind) ?? 0) + 1);
  }
  const done = countsText(applied);
  const wait = countsText(waiting);
  const parts: string[] = [];
  if (done.total > 0) parts.push(`recorded ${done.text}`);
  if (wait.total > 0) {
    parts.push(
      `${wait.text} ${wait.total === 1 ? "waits" : "wait"} for your approval: ${PREFIX} brain show ${taskId}`,
    );
  }
  if (parts.length > 0) return `Merged; ${parts.join("; ")}`;
  return (proposal?.entries.length ?? 0) > 0 ? "Merged; nothing new to record" : NOTHING_TO_RECORD;
}

async function writeLearning(
  ctx: Ctx,
  status: Learning["status"],
  signals: readonly string[],
  note: string,
): Promise<Learning> {
  const learning = LearningSchema.parse({
    schemaVersion: 1,
    taskId: ctx.task.id,
    status,
    signals: [...signals],
    note,
    finishedAt: ctx.d.now().toISOString(),
  } satisfies Learning);
  await ctx.d.runLog.writeJson(ctx.ref, paths.learning, learning, "internal");
  return learning;
}

/** Entries of the product that wait for the Operator, from the index (design 6.5 step 4). */
async function waitingInProduct(ctx: Ctx): Promise<number> {
  const index = ctx.d.brainIndex;
  if (!index) return 0;
  try {
    const rows = await index.list(ctx.task.tenantId, {
      projectId: ctx.task.projectId,
      statuses: [...WAITING_ENTRY_STATUSES],
    });
    return rows.filter((r) => r.taskId !== ctx.task.id).length;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await event(ctx, { type: "notice", note: `Brain entry index not read: ${message}` });
    return 0;
  }
}

/** `FailureStore.markLearned` for every record that was in the input (design 6.4 step 5). */
async function markInputLearned(ctx: Ctx, input: LearningInput): Promise<void> {
  const store = ctx.d.failures;
  const ids = input.failures.map((f) => f.id);
  if (!store || ids.length === 0) return;
  try {
    await store.markLearned(ctx.task.tenantId, ids, ctx.task.id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await event(ctx, { type: "notice", note: `Failure index not updated: ${message}` });
  }
}

/**
 * Steps 6 to 8 of design 6.5: the read view of the default branch tip, the writer, and the
 * proposal. Returns the failed learning outcome, or undefined when `proposal.json` was written.
 */
async function writeProposalStep(
  ctx: Ctx,
  project: Project,
  input: LearningInput,
  signals: readonly string[],
  switches: LearningSwitches,
  remainingUsd: number,
): Promise<Learning | undefined> {
  const { d } = ctx;
  const s = switches.settings;
  let ws: Workspace | undefined;
  try {
    ws = await d.host.ensureWorkspace(project, {
      taskId: brainWorkspaceId(ctx.task.id),
      branch: brainBranchName(ctx.task.id),
    });
    const roots = brainRoots(ctx, ws);
    const entries = await d.brain.entries(roots);
    const learning: LearningInput = { ...input, related: relatedEntries(input, entries) };
    await d.runLog.writeJson(ctx.ref, paths.learningInput, learning, "internal");
    const full = await d.brain.snapshot(roots);
    const tools = brainTools(ctx, ws);
    const limits = {
      lessons: s.maxLessonsPerTask,
      decisions: s.maxDecisionsPerTask,
      glossary: s.maxGlossaryPerTask,
      conventions: s.maxConventionsPerTask,
    };
    const call = brainWriterCall({
      task: ctx.task,
      learning,
      limits,
      brain: trimSnapshot(full, {
        machine: "brainWriter",
        text: [
          input.task.title,
          input.task.description,
          ...input.questions.map((q) => q.text),
        ].join("\n"),
        settings: s,
      }),
      cwd: ws.path,
      guard: guardFor(brainWriterPolicy({ mcpTools: tools.mcpTools })),
      toolServers: tools.toolServers,
      validate: (output) =>
        validateBrainWriterOutput(output, {
          input: learning,
          limits,
          brain: full,
          internalTerms: d.internalTerms,
          ...(d.secrets ? { secrets: d.secrets } : {}),
        }),
    });
    const folder = paths.learningRound;
    const { result, denials } = await runStep(ctx, call, { folder, remainingUsd });
    if (!result.ok) {
      const note = await recordStepFailure(ctx, "Learning failed", call, result, denials);
      await finishStep(ctx, folder, call, result);
      const text = `Merged; learning failed (${result.cause}). Retry: ${PREFIX} brain learn ${ctx.task.id}`;
      await event(ctx, { type: "notice", step: "learning", note });
      await d.notifier.notify({
        taskId: ctx.task.id,
        level: "warn",
        message: `${ctx.task.id}: ${text}`,
      });
      return writeLearning(ctx, "failed", signals, text);
    }
    const proposal = buildProposal({
      output: result.output,
      learning,
      existing: entries,
      task: { id: ctx.task.id, tenantId: ctx.task.tenantId, projectId: ctx.task.projectId },
      now: d.now().toISOString(),
    });
    // Artifacts before metas (the resume ordering rule).
    await writeProposal(ctx, proposal);
    if (result.output.covered.length > 0) {
      await event(ctx, {
        type: "notice",
        step: "learning",
        note: `Already in the brain: ${result.output.covered.map((c) => `${c.subject} (${c.path})`).join("; ")}`,
        data: { covered: result.output.covered },
      });
    }
    await finishStep(ctx, folder, call, result);
    await markInputLearned(ctx, learning);
    return undefined;
  } finally {
    if (ws) {
      await d.host
        .removeWorkspace(project, ws, { deleteBranchIfEmpty: true, deleteBranch: true })
        .catch(() => undefined);
    }
  }
}

/**
 * Steps 2 to 10 of design 6.5 without the final move: shared by the `learning` handler and by
 * `apptoria brain learn` (`mode: "learn"`, a done task, no transition). Returns `park` only for the
 * daily cap in the handler.
 */
export async function runLearning(
  ctx: Ctx,
  options: { mode: "step" | "learn" },
): Promise<LearningRun> {
  const { d } = ctx;
  const project = await loadProject(ctx);
  // Milestone 6 design 3.5: failed previews become failure records before the input is read.
  await recordPreviewFailures(ctx);
  const switches = await learningSwitches(ctx, project);
  const from: TaskState = "learning";

  const previous = await readLearning(ctx);
  const reuse =
    previous !== undefined &&
    !(options.mode === "learn" && RELEARN_STATUSES.includes(previous.status));
  let signals: string[] = previous?.signals ?? [];
  let proposal = await readProposal(ctx);

  if (!reuse && proposal === undefined) {
    if (switches.off !== undefined) {
      return {
        kind: "done",
        learning: await writeLearning(ctx, "off", [], "Merged; learning is off"),
      };
    }
    const { input } = await collectLearningInput(ctx, switches.settings);
    signals = learningSignals(input);
    if (signals.length === 0) {
      await d.runLog.writeJson(ctx.ref, paths.learningInput, input, "internal");
      return {
        kind: "done",
        learning: await writeLearning(ctx, "nothing_to_learn", [], NOTHING_TO_RECORD),
      };
    }
    const waiting = await waitingInProduct(ctx);
    if (waiting >= switches.settings.maxPendingEntries) {
      return {
        kind: "done",
        learning: await writeLearning(
          ctx,
          "skipped_pending_limit",
          signals,
          `Merged; not learned: ${waiting} brain entries of ${ctx.task.projectId} wait for your approval`,
        ),
      };
    }
    const allowed = await gate(ctx, from, { onTaskLimit: "report", step: "learning" });
    if (!allowed.ok) {
      if (allowed.limit !== undefined) {
        if (options.mode === "learn") {
          throw new LearnRefusedError(
            `${ctx.task.id} has no budget left for the learning step (${allowed.limit}); run it again with --add-budget <usd>`,
            "budget",
          );
        }
        return {
          kind: "done",
          learning: await writeLearning(
            ctx,
            "skipped_budget",
            signals,
            `Merged; not learned: ${allowed.limit}`,
          ),
        };
      }
      if (options.mode === "learn") {
        throw new LearnRefusedError(
          `${ctx.task.id}: the daily cap is reached; try again after midnight`,
          "daily_cap",
        );
      }
      return { kind: "park" };
    }
    const failed = await writeProposalStep(
      ctx,
      project,
      input,
      signals,
      switches,
      allowed.remainingUsd,
    );
    if (failed) return { kind: "done", learning: failed };
    proposal = await readProposal(ctx);
  } else if (
    reuse &&
    previous &&
    previous.status !== "proposed" &&
    previous.status !== "nothing_new"
  ) {
    return { kind: "done", learning: previous };
  }

  // Step 9: apply what may be applied on its own.
  const pendingApply = (proposal?.entries ?? []).some(
    (e) => e.status === "pending_apply" && e.layer === "project",
  );
  if (pendingApply && switches.autoApply) {
    const applied = await applyBrainChange(ctx, {
      actor: "factory",
      decidedBy: "factory",
      autoApply: true,
    });
    if (applied.status === "refused") {
      const note = `Brain change not applied (${applied.reason}): ${applied.detail}. Apply it later: ${PREFIX} brain apply ${ctx.task.id}`;
      await event(ctx, {
        type: "notice",
        step: "learning",
        note,
        data: { reason: applied.reason },
      });
      await d.notifier.notify({
        taskId: ctx.task.id,
        level: "warn",
        message: `${ctx.task.id}: ${note}`,
      });
    }
    proposal = await readProposal(ctx);
  } else if (pendingApply && switches.autoApplyOff) {
    await event(ctx, {
      type: "notice",
      step: "learning",
      note: `Not applied automatically: ${switches.autoApplyOff}`,
    });
  }

  // Step 10.
  const note = learningNote(ctx.task.id, proposal);
  const anyKept = (proposal?.entries ?? []).some((e) => e.status !== "duplicate");
  return {
    kind: "done",
    learning: await writeLearning(ctx, anyKept ? "proposed" : "nothing_new", signals, note),
  };
}
