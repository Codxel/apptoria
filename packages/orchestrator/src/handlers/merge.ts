import {
  type BrainChangeDecision,
  BrainDecisionSchema,
  type BrainEntryRow,
  type BrainGateCheck,
  BrainGateCheckSchema,
  type BrainProposal,
  BrainProposalSchema,
  brainBranchName,
  brainCommitMessage,
  brainGateAllows,
  brainGateTexts,
  brainMergeMessage,
  brainWorkspaceId,
  type DecisionRisk,
  decideBrainGate,
  type EntryStatus,
  gateAllowsMerge,
  type LearningInput,
  LearningInputSchema,
  learningSettings,
  type MergeDecision,
  MergeDecisionSchema,
  materializeEntries,
  type ProposedEntry,
  type Risk,
  type RiskGateCheck,
  WAITING_ENTRY_STATUSES,
  type Workspace,
} from "@apptoria/core";
import { type Ctx, event, loadProject, moveTask } from "../context.js";
import { recordFailure } from "../learning/failures.js";
import { evidenceNotes } from "../learning/proposal.js";
import { requireRunState } from "../run-state.js";
import { paths } from "./paths.js";
import { readGateCheck } from "./risk.js";

export type MergeRefusal = "gate" | "dirty" | "branch_moved" | "conflict";

export type MergeOutcome =
  | { status: "merged" | "already_merged"; baseBranch: string; mergeSha: string }
  | { status: "refused"; reason: MergeRefusal; detail: string };

/** Writes `decision.json` and appends the same record to `decisions.jsonl`. */
export async function recordDecision(ctx: Ctx, decision: MergeDecision): Promise<void> {
  const doc = MergeDecisionSchema.parse(decision);
  await ctx.d.runLog.writeJson(ctx.ref, paths.decision, doc, "internal");
  await ctx.d.runLog.appendLine(ctx.ref, paths.decisions, JSON.stringify(doc));
}

/** The risk summary a decision records (milestone 4 design 3.4). */
export function decisionRisk(risk: Risk, check: RiskGateCheck | undefined): DecisionRisk {
  return {
    final: risk.final,
    rules: risk.rules.level,
    model: risk.model.status === "classified" ? (risk.model.level ?? null) : null,
    modelStatus: risk.model.status,
    gate:
      check !== undefined && check.headSha === risk.headSha ? check.conclusion : "action_required",
  };
}

/**
 * The only merge path (milestone 4 design 7.1), for the factory (`automerge`) and the Operator
 * (`approve`): checks the gate first, records the decision, merges the reviewed head into the
 * default branch with a merge commit, records the merge, removes the worktree and the merged
 * branch, and moves `from -> merged`. A refusal changes nothing but the decision record. Never
 * pushes. A rerun after a crash finds the merge done (`already_merged`) and finishes.
 */
export async function mergeAndClose(
  ctx: Ctx,
  input: {
    actor: "factory" | "operator";
    decision: MergeDecision;
    from: "automerge" | "human_review";
    /** The note of the move to `merged`. */
    mergedNote?: (baseBranch: string, shortSha: string) => string;
  },
): Promise<MergeOutcome> {
  const { d } = ctx;
  const { decision } = input;
  const check = await readGateCheck(ctx);
  const allowed = gateAllowsMerge({
    headSha: decision.headSha,
    actor: input.actor,
    decision,
    ...(check !== undefined ? { check } : {}),
  });
  if (!allowed.allowed) return { status: "refused", reason: "gate", detail: allowed.reason };

  const state = await requireRunState(d.runLog, ctx.ref);
  const ws = state.workspace;
  if (!ws) throw new Error(`${ctx.task.id} has no worktree recorded in run.json`);
  const project = await loadProject(ctx);

  // The decision goes first, so a crash before the merge leaves the record of who decided.
  await recordDecision(ctx, decision);
  const merged = await d.host.merge(project, {
    branch: ws.branch,
    expectedHeadSha: decision.headSha,
    message: `Merge ${ctx.task.id}: ${ctx.task.title}`,
  });
  if (merged.status === "refused") return merged;

  const { defaultBranch } = await d.host.inspect(project);
  await recordDecision(ctx, {
    ...decision,
    merge: { baseBranch: defaultBranch, mergeSha: merged.mergeSha, strategy: "merge_commit" },
  });
  // The worktree and the branch go before the move, so a crash in between leaves the task where
  // it was and a rerun finishes it.
  await d.host.removeWorkspace(project, ws, {
    deleteBranchIfEmpty: false,
    deleteBranchIfMerged: true,
  });
  const short = merged.mergeSha.slice(0, 12);
  const note =
    input.mergedNote?.(defaultBranch, short) ?? `Merged into ${defaultBranch} as ${short}`;
  await moveTask(ctx, input.from, "merged", note);
  return { status: merged.status, baseBranch: defaultBranch, mergeSha: merged.mergeSha };
}

// Brain changes (milestone 5 design 7.4 and 7.5).

/** `07-learning/proposal.json` when it parses. */
export async function readProposal(ctx: Ctx): Promise<BrainProposal | undefined> {
  const parsed = BrainProposalSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.proposal),
  );
  return parsed.success ? parsed.data : undefined;
}

/** `07-learning/brain-gate.json` when it parses. */
export async function readBrainGate(ctx: Ctx): Promise<BrainGateCheck | undefined> {
  const parsed = BrainGateCheckSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.brainGate),
  );
  return parsed.success ? parsed.data : undefined;
}

/** `07-learning/decision.json` when it parses. */
export async function readBrainDecision(ctx: Ctx): Promise<BrainChangeDecision | undefined> {
  const parsed = BrainDecisionSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.brainDecision),
  );
  return parsed.success ? parsed.data : undefined;
}

/** The index row of a proposed entry. */
export function brainEntryRow(ctx: Ctx, entry: ProposedEntry, at: string): BrainEntryRow {
  return {
    tenantId: ctx.task.tenantId,
    taskId: ctx.task.id,
    entryId: entry.id,
    projectId: ctx.task.projectId,
    layer: entry.layer,
    kind: entry.kind,
    level: entry.level,
    status: entry.status,
    title: entry.title,
    ...(entry.applied ? { path: entry.applied.path } : {}),
    updatedAt: at,
  };
}

/**
 * Writes `proposal.json` and updates the entry index. The run folder is the truth: an index
 * error becomes one notice.
 */
export async function writeProposal(ctx: Ctx, proposal: BrainProposal): Promise<void> {
  const doc = BrainProposalSchema.parse(proposal);
  await ctx.d.runLog.writeJson(ctx.ref, paths.proposal, doc, "internal");
  const index = ctx.d.brainIndex;
  if (!index || doc.entries.length === 0) return;
  try {
    const at = ctx.d.now().toISOString();
    await index.upsert(doc.entries.map((e) => brainEntryRow(ctx, e, at)));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await event(ctx, { type: "notice", note: `Brain entry index not updated: ${message}` });
  }
}

/**
 * The only writer of the `brain-gate` check (design 7.3): `07-learning/brain-gate.json` and a
 * notice. In phase 2 it also posts the check run.
 */
export async function recordBrainGate(ctx: Ctx, check: BrainGateCheck): Promise<void> {
  const doc = BrainGateCheckSchema.parse(check);
  await ctx.d.runLog.writeJson(ctx.ref, paths.brainGate, doc, "internal");
  await event(ctx, {
    type: "notice",
    step: "learning",
    note: `Brain gate ${doc.conclusion}: ${doc.title}`,
    data: { conclusion: doc.conclusion, blockers: doc.blockers, headSha: doc.headSha },
  });
}

/** Writes `07-learning/decision.json` and appends the same record to `decisions.jsonl`. */
export async function recordBrainDecision(ctx: Ctx, decision: BrainChangeDecision): Promise<void> {
  const doc = BrainDecisionSchema.parse(decision);
  await ctx.d.runLog.writeJson(ctx.ref, paths.brainDecision, doc, "internal");
  await ctx.d.runLog.appendLine(ctx.ref, paths.brainDecisions, JSON.stringify(doc));
}

/** How long `applyBrainChange` waits for the product's brain lock (design 7.4 step 2). */
export const BRAIN_LOCK_WAIT_MS = 60_000;

export type BrainApplyRefusal = "gate" | "busy" | "dirty" | "conflict" | "branch_moved" | "stale";

export type BrainApplyResult =
  | { status: "applied"; mergeSha: string; paths: Record<string, string> }
  | { status: "nothing"; paths?: Record<string, string> }
  | { status: "refused"; reason: BrainApplyRefusal; detail: string };

/** Failure signatures with a record in the product in the last 90 days (design 7.4 step 4). */
async function recentTriggers(ctx: Ctx, days: number): Promise<string[]> {
  const store = ctx.d.failures;
  if (!store) return [];
  try {
    const since = new Date(ctx.d.now().getTime() - days * 86_400_000).toISOString();
    const records = await store.list(ctx.task.tenantId, { projectId: ctx.task.projectId, since });
    return [...new Set(records.map((r) => r.signature))];
  } catch {
    return [];
  }
}

/**
 * Applies proposed entries to the product's brain (design 7.4): under the product's brain lock,
 * on the short-lived branch `factory/brain/T-NNNN` from the default branch tip, one commit that
 * touches only `brain/`, the `brain-gate` check, the decision, and a merge commit. Never pushes.
 * With `actor: "factory"` only entries that may apply on their own count; `statuses` narrows
 * the entries the Operator applies. Factory-layer entries are left as they are (design 7.6).
 * With `applyHook.afterCommit`/`afterMerge` a test can stop the run between steps.
 */
export async function applyBrainChange(
  ctx: Ctx,
  input: {
    actor: "factory" | "operator";
    decidedBy: string;
    entryIds?: string[];
    comments?: string;
    statuses?: EntryStatus[];
    /** Applying on its own is on (design 7.3); recorded in the check either way. */
    autoApply: boolean;
  },
): Promise<BrainApplyResult> {
  const { d } = ctx;
  const proposal = await readProposal(ctx);
  if (!proposal) return { status: "nothing" };
  const statuses: EntryStatus[] =
    input.actor === "factory"
      ? ["pending_apply"]
      : (input.statuses ?? ["pending_apply", "pending_approval"]);
  const wanted = (e: ProposedEntry) =>
    (input.entryIds === undefined || input.entryIds.includes(e.id)) &&
    statuses.includes(e.status) &&
    e.layer === "project" &&
    (input.actor === "operator" || e.level === "auto");
  const chosen = proposal.entries.filter(wanted);
  if (chosen.length === 0) return { status: "nothing" };

  const project = await loadProject(ctx);
  const lock = await d.locks.acquire(
    { tenantId: ctx.task.tenantId, projectId: ctx.task.projectId },
    "brain",
    d.brainLockWaitMs ?? BRAIN_LOCK_WAIT_MS,
  );
  const settings = learningSettings(d.config);
  const save = async (update: (e: ProposedEntry) => ProposedEntry) => {
    const fresh = (await readProposal(ctx)) ?? proposal;
    const ids = new Set(chosen.map((e) => e.id));
    await writeProposal(ctx, {
      ...fresh,
      entries: fresh.entries.map((e) => (ids.has(e.id) ? update(e) : e)),
    });
  };
  const noteAll = (note: string) =>
    save((e) => (WAITING_ENTRY_STATUSES.includes(e.status) ? { ...e, statusNote: note } : e));
  if (!lock) {
    const detail = `another brain change of ${ctx.task.projectId} is being applied`;
    await noteAll(`Not applied (busy): ${detail}`);
    return { status: "refused", reason: "busy", detail };
  }
  let ws: Workspace | undefined;
  try {
    ws = await d.host.ensureWorkspace(project, {
      taskId: brainWorkspaceId(ctx.task.id),
      branch: brainBranchName(ctx.task.id),
    });
    // A branch a crashed run left is reset to the default branch tip before reading (13).
    await d.host.commitFiles(ws, {
      files: [],
      message: brainCommitMessage(ctx.task.id),
      resetToBase: true,
    });
    const roots = { factoryBrainDir: d.factoryBrainDir, projectRoot: ws.path };
    const existing = (await d.brain.entries(roots)).filter((e) => e.layer === "project");
    const input6 = LearningInputSchema.safeParse(
      await d.runLog.readJson(ctx.ref, paths.learningInput),
    );
    const now = d.now();
    const materialized = materializeEntries(chosen, existing, {
      taskId: ctx.task.id,
      date: localDate(now),
      maxActiveLessons: settings.maxActiveLessons,
      actor: input.actor,
      recentTriggers: await recentTriggers(ctx, 90),
      ...(input6.success ? { evidenceNotes: evidenceNotes(chosen, input6.data) } : {}),
    });
    const at = now.toISOString();
    const pathsOf: Record<string, string> = {};
    const settle = (e: ProposedEntry, extra?: { commitSha?: string; mergeSha?: string }) => {
      const r = materialized.results[e.id];
      if (!r) return e;
      if (r.status === "duplicate") {
        const { statusNote: _n, ...rest } = e;
        return { ...rest, status: "duplicate" as const, statusNote: r.note };
      }
      if (r.status === "stale") return { ...e, statusNote: `Not applied (stale): ${r.note}` };
      if (r.status === "applied" || extra !== undefined) {
        const { statusNote: _n, ...rest } = e;
        pathsOf[e.id] = r.path;
        return {
          ...rest,
          status: "applied" as const,
          applied: {
            path: r.path,
            ...(extra?.commitSha ? { commitSha: extra.commitSha } : {}),
            ...(extra?.mergeSha ? { mergeSha: extra.mergeSha } : {}),
            at,
            by: input.decidedBy,
          },
        };
      }
      return e;
    };

    if (materialized.files.length === 0) {
      await save((e) => settle(e));
      await markLessonsLearned(ctx, chosen, pathsOf, input6.success ? input6.data : undefined);
      await d.host.removeWorkspace(project, ws, { deleteBranchIfEmpty: true, deleteBranch: true });
      ws = undefined;
      return { status: "nothing", paths: pathsOf };
    }

    const commit = await d.host.commitFiles(ws, {
      files: materialized.files.map((f) => ({ path: f.path, text: f.text })),
      message: brainCommitMessage(ctx.task.id),
      resetToBase: true,
    });
    const { defaultBranch } = await d.host.inspect(project);
    const gate = decideBrainGate({
      files: materialized.files.map((f) => ({ path: f.path, op: f.op, text: f.text })),
      autoApply: input.autoApply,
      limits: {
        maxLessonsPerTask: settings.maxLessonsPerTask,
        maxDecisionsPerTask: settings.maxDecisionsPerTask,
      },
    });
    const texts = brainGateTexts(gate);
    const entryIds = chosen.map((e) => e.id);
    const check: BrainGateCheck = {
      schemaVersion: 1,
      name: "brain-gate",
      taskId: ctx.task.id,
      tenantId: ctx.task.tenantId,
      projectId: ctx.task.projectId,
      headSha: commit.sha,
      baseBranch: defaultBranch,
      entryIds,
      files: materialized.files.map((f) => f.path),
      status: "completed",
      conclusion: gate.conclusion,
      blockers: gate.blockers,
      title: texts.title,
      summary: texts.summary,
      completedAt: at,
    };
    await recordBrainGate(ctx, check);
    const comments = input.comments?.trim() || undefined;
    const decision: BrainChangeDecision = {
      schemaVersion: 1,
      taskId: ctx.task.id,
      decision: input.actor === "factory" ? "auto_applied" : "approved",
      decidedBy: input.actor === "factory" ? "factory" : input.decidedBy,
      role: input.actor,
      decidedAt: at,
      entryIds,
      headSha: commit.sha,
      ...(comments !== undefined ? { comments } : {}),
    };
    const allowed = brainGateAllows({ headSha: commit.sha, actor: input.actor, check, decision });
    if (!allowed.allowed) {
      await d.host.removeWorkspace(project, ws, { deleteBranchIfEmpty: true, deleteBranch: true });
      ws = undefined;
      await noteAll(`Not applied (gate): ${allowed.reason}`);
      return { status: "refused", reason: "gate", detail: allowed.reason };
    }

    // The decision goes first, so a crash before the merge leaves the record of who decided.
    await recordBrainDecision(ctx, decision);
    const merged = await d.host.merge(project, {
      branch: brainBranchName(ctx.task.id),
      expectedHeadSha: commit.sha,
      message: brainMergeMessage(ctx.task.id),
    });
    if (merged.status === "refused") {
      await d.host.removeWorkspace(project, ws, { deleteBranchIfEmpty: true, deleteBranch: true });
      ws = undefined;
      await noteAll(`Not applied (${merged.reason}): ${merged.detail}`);
      await recordFailure(ctx, {
        kind: "merge_refused",
        step: "learning",
        reason: `merge refused: ${merged.reason}`,
        summary: `Brain change not merged (${merged.reason}): ${merged.detail}`,
      });
      return { status: "refused", reason: merged.reason, detail: merged.detail };
    }

    await recordBrainDecision(ctx, {
      ...decision,
      merge: { baseBranch: defaultBranch, mergeSha: merged.mergeSha, strategy: "merge_commit" },
    });
    await d.host.removeWorkspace(project, ws, {
      deleteBranchIfEmpty: true,
      deleteBranchIfMerged: true,
      deleteBranch: true,
    });
    ws = undefined;
    await save((e) => settle(e, { commitSha: commit.sha, mergeSha: merged.mergeSha }));
    await markLessonsLearned(ctx, chosen, pathsOf, input6.success ? input6.data : undefined);
    const listed = Object.values(pathsOf);
    await event(ctx, {
      type: "notice",
      step: "learning",
      note: `Brain change merged into ${defaultBranch} as ${merged.mergeSha.slice(0, 12)}: ${listed.join(", ")}`,
      data: { mergeSha: merged.mergeSha, paths: listed, retired: materialized.retired },
    });
    return { status: "applied", mergeSha: merged.mergeSha, paths: pathsOf };
  } finally {
    if (ws) {
      await d.host
        .removeWorkspace(project, ws, { deleteBranchIfEmpty: true, deleteBranch: true })
        .catch(() => undefined);
    }
    await lock.release();
  }
}

/** `FailureStore.markLearned` with the lesson path for the records behind each applied lesson. */
async function markLessonsLearned(
  ctx: Ctx,
  entries: readonly ProposedEntry[],
  pathsOf: Record<string, string>,
  learning: LearningInput | undefined,
): Promise<void> {
  const store = ctx.d.failures;
  if (!store || !learning) return;
  for (const e of entries) {
    const path = pathsOf[e.id];
    if (e.kind !== "lesson" || path === undefined) continue;
    const ids = e.evidence.filter((ev) => ev.kind === "failure").map((ev) => ev.ref);
    if (ids.length === 0) continue;
    try {
      await store.markLearned(ctx.task.tenantId, ids, ctx.task.id, path);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await event(ctx, { type: "notice", note: `Failure index not updated: ${message}` });
    }
  }
}

/** `YYYY-MM-DD` in local time. */
function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/**
 * The Operator rejects waiting entries (design 7.5): they become `rejected` and a decision is
 * recorded. No git. Returns the ids rejected; none when nothing was waiting.
 */
export async function rejectBrainEntries(
  ctx: Ctx,
  input: { entryIds?: string[]; decidedBy: string; comments: string },
): Promise<string[]> {
  const comments = input.comments.trim();
  if (comments === "") throw new Error("Rejecting needs comments: why the entries are wrong");
  const proposal = await readProposal(ctx);
  if (!proposal) return [];
  const ids = proposal.entries
    .filter(
      (e) =>
        (input.entryIds === undefined || input.entryIds.includes(e.id)) &&
        WAITING_ENTRY_STATUSES.includes(e.status),
    )
    .map((e) => e.id);
  if (ids.length === 0) return [];
  await recordBrainDecision(ctx, {
    schemaVersion: 1,
    taskId: ctx.task.id,
    decision: "rejected",
    decidedBy: input.decidedBy,
    role: "operator",
    decidedAt: ctx.d.now().toISOString(),
    entryIds: ids,
    comments,
  });
  await writeProposal(ctx, {
    ...proposal,
    entries: proposal.entries.map((e) =>
      ids.includes(e.id)
        ? { ...e, status: "rejected", statusNote: `Rejected by ${input.decidedBy}: ${comments}` }
        : e,
    ),
  });
  return ids;
}
