import {
  fixedPreviewNote,
  LeakError,
  type Preview,
  type PreviewRequest,
  PreviewRequestSchema,
  type PreviewRow,
  PreviewSchema,
  type PreviewTrigger,
  type Project,
  previewLabel,
  previewSettings,
  renderFallbackNote,
  renderWhatToTest,
  type Spec,
} from "@apptoria/core";
import { guardFor, noToolsPolicy } from "@apptoria/hooks";
import { previewNoteCall, validatePreviewNote } from "@apptoria/machines";
import { checkLimits, computeCost, dailyCapUsd, dailyGate, startOfLocalDay } from "../budget.js";
import { type Ctx, event, finishStep, leakOptions, loadProject, runStep } from "../context.js";
import { readSpec } from "../handlers/load.js";
import { paths } from "../handlers/paths.js";
import type { BuildUnit } from "../handlers/unit.js";
import { recordFailure } from "../learning/failures.js";
import { writeClientArtifact } from "../publish.js";
import { requireRunState } from "../run-state.js";
import { type PreviewFacts, readPreviewFacts } from "./facts.js";

/** The command prefix named in notices; the CLI prints its own hints. */
export const PREVIEW_PREFIX = "apptoria";

/** `PreviewHost.kind` of phase 1, recorded in `preview.json`. */
export const LOCAL_PREVIEW_HOST = "local";

type Increment = Spec["increments"][number];

/** The local day of `d` as `YYYY-MM-DD`. */
export function localDate(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Previews are recorded only when the config and the environment allow them and a preview store
 * is wired (milestone 6 design 3.6).
 */
export function previewsEnabled(ctx: Pick<Ctx, "d">): boolean {
  return (
    ctx.d.previews !== undefined && previewSettings(ctx.d.config).enabled && !ctx.d.env.previewsOff
  );
}

/**
 * The waiting on-demand request (`--now`), or undefined. A request is used when
 * `request.used.json` holds the same request: the run log cannot rename or delete a file.
 */
export async function pendingRequest(ctx: Ctx): Promise<PreviewRequest | undefined> {
  const request = PreviewRequestSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.previewRequest),
  );
  if (!request.success) return undefined;
  const used = PreviewRequestSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.previewRequestUsed),
  );
  if (used.success && used.data.requestedAt === request.data.requestedAt) return undefined;
  return request.data;
}

/** Marks the waiting request used (`request.used.json`), when there is one. */
export async function markRequestUsed(ctx: Ctx): Promise<void> {
  const request = await pendingRequest(ctx);
  if (request) await ctx.d.runLog.writeJson(ctx.ref, paths.previewRequestUsed, request, "internal");
}

/** The increment a unit's commit ends with: the unit's own, or the last one for a fix round. */
export function previewIncrement(
  spec: Spec,
  unit: BuildUnit,
): { increment: Increment; index: number } {
  if (unit.kind === "increment") return { increment: unit.increment, index: unit.index };
  const index = spec.increments.length - 1;
  return { increment: spec.increments[index] as Increment, index };
}

/** The task budget and the daily cap for the note, with no side effect: no block, no deferral. */
async function noteBudget(
  ctx: Ctx,
): Promise<{ ok: true; remainingUsd: number } | { ok: false; reason: string }> {
  const cost = await computeCost(ctx.d.runLog, ctx.ref, ctx.task);
  const check = checkLimits(cost, ctx.d.config, { taskId: ctx.task.id, steps: "previewNote" });
  if (!check.ok) return { ok: false, reason: check.note };
  const taskLeft = ctx.task.budgetUsd - cost.totalUsd;
  const cap = dailyCapUsd(ctx.d.config, ctx.d.env);
  if (cap === undefined || !ctx.d.ledger) return { ok: true, remainingUsd: taskLeft };
  const today = await ctx.d.ledger.total({
    tenantId: ctx.task.tenantId,
    since: startOfLocalDay(ctx.d.now()).toISOString(),
  });
  const daily = dailyGate(today, cap);
  if (!daily.ok) return { ok: false, reason: daily.note };
  return { ok: true, remainingUsd: Math.min(taskLeft, daily.remainingUsd) };
}

type NoteResult = {
  note: Preview["note"];
  /** Writes the step metas and cost; called after `preview.json` (artifacts before metas). */
  finish: () => Promise<void>;
};

/**
 * Writes `what-to-test.md` (design 8.3): the machine's note when the budget allows and the step
 * succeeds, else the note written by code, else two fixed lines. Never throws for the machine.
 */
async function writeNote(
  ctx: Ctx,
  input: {
    row: PreviewRow;
    spec: Spec;
    increment: Increment;
    index: number;
    facts: PreviewFacts;
    date: string;
    cwd: string;
  },
): Promise<NoteResult> {
  const { row, spec, increment, index, facts, date } = input;
  const noFinish = async () => undefined;
  const settings = previewSettings(ctx.d.config);
  const builtBefore = spec.increments.slice(0, index);
  const notBuilt = spec.increments.slice(index + 1);
  const notePath = paths.previewNote(row.previewId);
  const sampleData = facts.commands.sampleData;
  const context = {
    taskId: ctx.task.id,
    previewId: row.previewId,
    date,
    sampleData,
    ...(facts.previewMd !== undefined ? { previewMd: facts.previewMd } : {}),
    language: ctx.task.language,
    leakOptions: leakOptions(ctx),
  };

  const writeCodeNote = async (fallbackReason: string): Promise<Preview["note"]> => {
    const text = renderFallbackNote({
      increment,
      criteria: spec.acceptanceCriteria,
      notBuilt,
      ...context,
    });
    try {
      await writeClientArtifactOf(ctx, notePath, text);
    } catch (error) {
      if (!(error instanceof LeakError)) throw error;
      await writeClientArtifactOf(ctx, notePath, fixedPreviewNote(ctx.task.language));
      return {
        source: "code",
        fallbackReason: `${fallbackReason}; the code note did not pass the leak filter`,
      };
    }
    return { source: "code", fallbackReason };
  };

  const budget = await noteBudget(ctx);
  if (!budget.ok) {
    return { note: await writeCodeNote(`no budget: ${budget.reason}`), finish: noFinish };
  }

  const folder = paths.previewNoteStep(row.previewId);
  const call = previewNoteCall({
    task: ctx.task,
    spec,
    increment,
    builtBefore,
    notBuilt,
    sampleData,
    ...(facts.previewMd !== undefined ? { previewMd: facts.previewMd } : {}),
    limits: { maxSteps: settings.noteMaxSteps },
    cwd: input.cwd,
    guard: guardFor(noToolsPolicy()),
    validate: (output) =>
      validatePreviewNote(output, {
        increment,
        builtBefore,
        maxSteps: settings.noteMaxSteps,
        leakOptions: leakOptions(ctx),
      }),
  });
  await ctx.d.runLog.writeJson(
    ctx.ref,
    paths.previewNoteInput(row.previewId),
    {
      schemaVersion: 1,
      taskId: ctx.task.id,
      previewId: row.previewId,
      incrementId: increment.id,
      builtBefore: builtBefore.map((i) => i.id),
      notBuilt: notBuilt.map((i) => i.id),
      sampleData,
      promptVersion: call.promptVersion,
    },
    "internal",
  );
  const { result, denials } = await runStep(ctx, call, {
    folder,
    remainingUsd: budget.remainingUsd,
  });
  if (!result.ok) {
    // Design 8.3: recorded, and `lastFailure` is not set, so nothing probes or blocks.
    await recordFailure(ctx, {
      kind: "step_failed",
      step: call.step,
      machine: call.machine,
      cause: result.cause,
      ...(result.reason !== "validation" ? { result: result.reason } : {}),
      denied: denials,
      reason: result.errors[0] ?? result.reason,
      summary: `Preview note failed (${result.reason}, cause ${result.cause}): ${result.errors[0] ?? ""}`,
    });
    const note = await writeCodeNote(`the note step failed (${result.reason})`);
    return { note, finish: () => finishStep(ctx, folder, call, result) };
  }
  let note: Preview["note"] = { source: "model" };
  try {
    await writeClientArtifactOf(
      ctx,
      notePath,
      renderWhatToTest(result.output, { ...context, incrementTitle: increment.title }),
    );
  } catch (error) {
    if (!(error instanceof LeakError)) throw error;
    note = await writeCodeNote("the note did not pass the leak filter");
  }
  return { note, finish: () => finishStep(ctx, folder, call, result) };
}

async function writeClientArtifactOf(ctx: Ctx, path: string, text: string): Promise<void> {
  await writeClientArtifact(ctx.d, ctx.task, path, text);
}

/**
 * The one creator of preview records (milestone 6 design 5.3), under the task lock: the row, the
 * note, and `preview.json`, then the row goes to `requested` for the supervisor. Re-entrant: a
 * row past `preparing` is returned as it is, and a row in `preparing` is finished.
 */
export async function publishPreview(
  ctx: Ctx,
  input: { unit: BuildUnit; sha: string; trigger: PreviewTrigger; requestedBy: string },
): Promise<PreviewRow> {
  const store = ctx.d.previews;
  if (!store) throw new Error("no preview store is configured");
  const existing = await store.find(ctx.ref, input.unit.id, input.sha);
  if (existing && existing.status !== "preparing") {
    if (input.trigger === "on_demand") await markRequestUsed(ctx);
    return existing;
  }

  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const spec = await readSpec(ctx);
  const project: Project = await loadProject(ctx);
  const { increment, index } = previewIncrement(spec, input.unit);
  const settings = previewSettings(ctx.d.config);
  const now = ctx.d.now();
  const baseSha = state.workspace?.baseSha ?? input.sha;
  const row =
    existing ??
    (await store.create({
      tenantId: ctx.task.tenantId,
      taskId: ctx.task.id,
      projectId: ctx.task.projectId,
      unitId: input.unit.id,
      incrementId: increment.id,
      commitSha: input.sha,
      baseSha,
      trigger: input.trigger,
      requestedBy: input.requestedBy,
      requestedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + settings.maxAgeDays * 86_400_000).toISOString(),
    }));
  const date = localDate(new Date(row.requestedAt));

  // `preview.json` is written only after the note, so a rerun that finds it skips the note.
  let preview = PreviewSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.preview(row.previewId)),
  ).data;
  if (!preview) {
    const facts = await readPreviewFacts(ctx.d.host, project, input.sha);
    const { note, finish } = await writeNote(ctx, {
      row,
      spec,
      increment,
      index,
      facts,
      date,
      cwd: state.workspace?.path ?? project.location,
    });
    preview = PreviewSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      tenantId: ctx.task.tenantId,
      projectId: ctx.task.projectId,
      id: row.previewId,
      unitId: row.unitId,
      incrementId: row.incrementId,
      incrementTitle: increment.title,
      commitSha: row.commitSha,
      baseSha: row.baseSha,
      trigger: row.trigger,
      host: LOCAL_PREVIEW_HOST,
      status: "requested",
      desired: "running",
      label: previewLabel({
        taskId: ctx.task.id,
        previewId: row.previewId,
        date,
        language: ctx.task.language,
      }),
      sampleData: facts.commands.sampleData,
      note,
      checks: [],
      requestedBy: row.requestedBy,
      requestedAt: row.requestedAt,
      expiresAt: row.expiresAt,
    } satisfies Preview);
    await ctx.d.runLog.writeJson(ctx.ref, paths.preview(row.previewId), preview, "internal");
    await finish();
  }

  const updated =
    (await store.update(
      ctx.ref,
      row.previewId,
      { status: "preparing" },
      {
        status: "requested",
        desired: "running",
      },
    )) ??
    (await store.get(ctx.ref, row.previewId)) ??
    row;
  if (row.trigger === "on_demand" || input.trigger === "on_demand") await markRequestUsed(ctx);
  if (row.trigger === "every_n_tasks") {
    await store.resetProjectCounter({
      tenantId: ctx.task.tenantId,
      projectId: ctx.task.projectId,
    });
  }
  await event(ctx, {
    type: "notice",
    step: "previewing",
    note: `Preview ${row.previewId} recorded for ${row.incrementId} at ${row.commitSha.slice(0, 7)}`,
    data: { previewId: row.previewId, trigger: row.trigger, note: preview.note.source },
  });
  if (ctx.d.runnerLive && !(await ctx.d.runnerLive().catch(() => false))) {
    await ctx.d.notifier.notify({
      taskId: ctx.task.id,
      level: "info",
      message: `Preview ${row.previewId} of ${ctx.task.id} is recorded but not served: the background runner is not running. Start it: ${PREVIEW_PREFIX} runner start`,
    });
  }
  return updated;
}
