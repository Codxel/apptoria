import {
  type BrainChangeDecision,
  BrainDecisionSchema,
  type BrainEntryRow,
  type BrainFileOp,
  type BrainGateCheck,
  BrainGateCheckSchema,
  type BrainProposal,
  BrainProposalSchema,
  brainBranchName,
  brainCommitMessage,
  brainGateAllows,
  brainGateTexts,
  brainMergeMessage,
  brainRevertCommitMessage,
  brainRevertMergeMessage,
  brainWorkspaceId,
  conventionLine,
  type DecisionRisk,
  decideBrainGate,
  type EntryStatus,
  type GitIdentity,
  gateAllowsMerge,
  glossaryLine,
  isDecisionPath,
  isLessonPath,
  type LearnedBrainStore,
  type LearningInput,
  LearningInputSchema,
  learningSettings,
  type MaterializedEntry,
  type MergeDecision,
  MergeDecisionSchema,
  materializeEntries,
  type Project,
  type ProposedEntry,
  parseDecision,
  parseLesson,
  type Risk,
  type RiskGateCheck,
  removeLine,
  setStatusLine,
  taskMergeMessage,
  WAITING_ENTRY_STATUSES,
  type Workspace,
  withdrawnStatus,
} from "@apptoria/core";
import { type Ctx, event, loadProject, moveTask } from "../context.js";
import { recordFailure } from "../learning/failures.js";
import { evidenceNotes } from "../learning/proposal.js";
import { markTaskPreviewsRemoved } from "../preview/cleanup.js";
import { commitAuthorFor } from "../product-traces.js";
import { requireRunState } from "../run-state.js";
import { mergeUnderLock } from "../sync/carry.js";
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
    ...(risk.final === "medium" && check?.headSha === risk.headSha && check.boundedMedium?.eligible
      ? { boundedMedium: true }
      : {}),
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
  // Milestone 8 items 24 and 25: a neutral message (the task id stays in the decision record
  // and the audit log) and the product's neutral author.
  const { author } = await commitAuthorFor(ctx, project);
  const merged = await d.host.merge(project, {
    branch: ws.branch,
    expectedHeadSha: decision.headSha,
    message: taskMergeMessage(ctx.task.title, d.internalTerms),
    author,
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
  // Milestone 6 design 6.6: the previews of a merged task go.
  await markTaskPreviewsRemoved(ctx, "merged");
  const short = merged.mergeSha.slice(0, 12);
  const note =
    input.mergedNote?.(defaultBranch, short) ?? `Merged into ${defaultBranch} as ${short}`;
  await moveTask(ctx, input.from, "merged", note);
  return { status: merged.status, baseBranch: defaultBranch, mergeSha: merged.mergeSha };
}

// Brain changes (milestone 5 design 7.4 and 7.5).

/**
 * The merge of a brain branch under the product merge lock (milestone 7 design 6.11), taken
 * inside the brain lock the caller holds: lock order is always `brain` then `merge`.
 */
async function brainMerge(
  ctx: Ctx,
  project: Project,
  input: { branch: string; expectedHeadSha: string; message: string; author?: GitIdentity },
): Promise<
  | { status: "merged" | "already_merged"; mergeSha: string }
  | { status: "refused"; reason: "dirty" | "branch_moved" | "conflict" | "busy"; detail: string }
> {
  const locked = await mergeUnderLock(ctx, () => ctx.d.host.merge(project, input));
  if (!locked.acquired) {
    return {
      status: "refused",
      reason: "busy",
      detail: `another merge of ${ctx.task.projectId} is in progress`,
    };
  }
  return locked.value;
}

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
  /** `mergeSha` is absent when only factory-scope lessons were written (design 7.6). */
  | { status: "applied"; mergeSha?: string; paths: Record<string, string> }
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
 * Applies proposed entries (design 7.4 and 7.6), under the product's brain lock. Project-layer
 * entries go to the product's brain: on the short-lived branch `factory/brain/T-NNNN` from the
 * default branch tip, one commit that touches only `brain/`, the `brain-gate` check, the
 * decision, and a merge commit. Never pushes. Factory-layer lessons always need the Operator and
 * go to the learned folder (`LearnedBrainStore`), never to the tracked brain; no git and no
 * check. With `actor: "factory"` only entries that may apply on their own count; `statuses`
 * narrows the entries the Operator applies. A refusal of the project part leaves the
 * factory-layer entries waiting too.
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
    (e.layer === "project" || input.actor === "operator") &&
    (input.actor === "operator" || e.level === "auto");
  const chosen = proposal.entries.filter(wanted);
  if (chosen.length === 0) return { status: "nothing" };
  const projectEntries = chosen.filter((e) => e.layer === "project");
  const factoryEntries = chosen.filter((e) => e.layer !== "project");
  if (factoryEntries.length > 0 && !d.learned) {
    throw new Error(
      `${ctx.task.id}: factory-scope entries need the learned brain folder, which is not configured`,
    );
  }

  const lock = await d.locks.acquire(
    { tenantId: ctx.task.tenantId, projectId: ctx.task.projectId },
    "brain",
    d.brainLockWaitMs ?? BRAIN_LOCK_WAIT_MS,
  );
  if (!lock) {
    const detail = `another brain change of ${ctx.task.projectId} is being applied`;
    await saveEntries(ctx, proposal, chosen, (e) =>
      WAITING_ENTRY_STATUSES.includes(e.status)
        ? { ...e, statusNote: `Not applied (busy): ${detail}` }
        : e,
    );
    return { status: "refused", reason: "busy", detail };
  }
  try {
    let project: BrainApplyResult = { status: "nothing" };
    if (projectEntries.length > 0) {
      project = await applyProjectEntries(ctx, { ...input, proposal, chosen: projectEntries });
      if (project.status === "refused") return project;
    }
    if (factoryEntries.length === 0) return project;
    const learned = await applyFactoryEntries(ctx, {
      decidedBy: input.decidedBy,
      ...(input.comments !== undefined ? { comments: input.comments } : {}),
      proposal,
      chosen: factoryEntries,
    });
    const paths = { ...(project.paths ?? {}), ...learned.paths };
    if (project.status === "applied") return { ...project, paths };
    if (learned.written) return { status: "applied", paths };
    return Object.keys(paths).length > 0 ? { status: "nothing", paths } : { status: "nothing" };
  } finally {
    await lock.release();
  }
}

/** Rewrites the given entries of the latest `proposal.json` with `update`. */
async function saveEntries(
  ctx: Ctx,
  fallback: BrainProposal,
  entries: readonly ProposedEntry[],
  update: (e: ProposedEntry) => ProposedEntry,
): Promise<void> {
  const fresh = (await readProposal(ctx)) ?? fallback;
  const ids = new Set(entries.map((e) => e.id));
  await writeProposal(ctx, {
    ...fresh,
    entries: fresh.entries.map((e) => (ids.has(e.id) ? update(e) : e)),
  });
}

/** The project part of `applyBrainChange` (design 7.4 steps 3 to 10). Holds the brain lock. */
async function applyProjectEntries(
  ctx: Ctx,
  input: {
    actor: "factory" | "operator";
    decidedBy: string;
    comments?: string;
    autoApply: boolean;
    proposal: BrainProposal;
    chosen: ProposedEntry[];
  },
): Promise<BrainApplyResult> {
  const { d } = ctx;
  const { chosen } = input;
  const project = await loadProject(ctx);
  const settings = learningSettings(d.config);
  const save = (update: (e: ProposedEntry) => ProposedEntry) =>
    saveEntries(ctx, input.proposal, chosen, update);
  const noteAll = (note: string) =>
    save((e) => (WAITING_ENTRY_STATUSES.includes(e.status) ? { ...e, statusNote: note } : e));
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
      author: (await commitAuthorFor(ctx, project)).author,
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
    const settle = (e: ProposedEntry, extra?: { commitSha?: string; mergeSha?: string }) =>
      settleEntry(e, materialized.results[e.id], pathsOf, at, input.decidedBy, extra);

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
      author: (await commitAuthorFor(ctx, project)).author,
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
    const entryIds = chosen.map((e) => e.id);
    const check = brainGateCheck(ctx, {
      headSha: commit.sha,
      baseBranch: defaultBranch,
      entryIds,
      files: materialized.files.map((f) => f.path),
      gate,
      at,
    });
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
    const merged = await brainMerge(ctx, project, {
      branch: brainBranchName(ctx.task.id),
      expectedHeadSha: commit.sha,
      message: brainMergeMessage(ctx.task.id),
      author: (await commitAuthorFor(ctx, project)).author,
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
  }
}

/** An entry after `materializeEntries`: duplicate, stale (still waiting), or applied. */
function settleEntry(
  e: ProposedEntry,
  r: MaterializedEntry | undefined,
  pathsOf: Record<string, string>,
  at: string,
  by: string,
  extra?: { commitSha?: string; mergeSha?: string },
): ProposedEntry {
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
        by,
      },
    };
  }
  return e;
}

/** The `brain-gate` check of a brain commit, with the fixed texts. */
function brainGateCheck(
  ctx: Ctx,
  input: {
    headSha: string;
    baseBranch: string;
    entryIds: string[];
    files: string[];
    gate: ReturnType<typeof decideBrainGate>;
    at: string;
  },
): BrainGateCheck {
  const texts = brainGateTexts(input.gate);
  return {
    schemaVersion: 1,
    name: "brain-gate",
    taskId: ctx.task.id,
    tenantId: ctx.task.tenantId,
    projectId: ctx.task.projectId,
    headSha: input.headSha,
    baseBranch: input.baseBranch,
    entryIds: input.entryIds,
    files: input.files,
    status: "completed",
    conclusion: input.gate.conclusion,
    blockers: input.gate.blockers,
    title: texts.title,
    summary: texts.summary,
    completedAt: input.at,
  };
}

/** The factory layer as files: every entry, and the paths of the tracked brain of the factory clone. */
async function factoryLayer(ctx: Ctx, learnedDir: string) {
  const { d } = ctx;
  const project = await loadProject(ctx);
  const tracked = await d.brain.entries({
    factoryBrainDir: d.factoryBrainDir,
    projectRoot: project.location,
  });
  const all = await d.brain.entries({
    factoryBrainDir: d.factoryBrainDir,
    factoryLearnedDir: learnedDir,
    projectRoot: project.location,
  });
  return {
    existing: all.filter((e) => e.layer === "factory"),
    tracked: new Set(tracked.filter((e) => e.layer === "factory").map((e) => e.path)),
  };
}

/**
 * Factory-scope lessons approved by the Operator (design 7.6): written to the learned folder,
 * read at once as part of the factory layer. The tracked brain of the factory clone is never
 * written: an entry that would change a tracked file stays waiting as stale. The decision is
 * recorded with no `headSha`. Holds the brain lock.
 */
async function applyFactoryEntries(
  ctx: Ctx,
  input: { decidedBy: string; comments?: string; proposal: BrainProposal; chosen: ProposedEntry[] },
): Promise<{ written: boolean; paths: Record<string, string> }> {
  const { d } = ctx;
  const learned = d.learned as LearnedBrainStore;
  const { existing, tracked } = await factoryLayer(ctx, learned.dir());
  const pathsOf: Record<string, string> = {};
  const now = d.now();
  const at = now.toISOString();
  const outside = input.chosen.filter(
    (e) => e.kind !== "lesson" || (e.supersedes !== undefined && tracked.has(e.supersedes)),
  );
  const rest = input.chosen.filter((e) => !outside.includes(e));
  const input6 = LearningInputSchema.safeParse(
    await d.runLog.readJson(ctx.ref, paths.learningInput),
  );
  const materialized = materializeEntries(rest, existing, {
    taskId: ctx.task.id,
    date: localDate(now),
    // The cap of active lessons is per product (design 8.5); the learned folder is not retired.
    maxActiveLessons: Number.MAX_SAFE_INTEGER,
    actor: "operator",
    ...(input6.success ? { evidenceNotes: evidenceNotes(rest, input6.data) } : {}),
  });
  const results: Record<string, MaterializedEntry> = { ...materialized.results };
  for (const e of outside) {
    results[e.id] = {
      status: "stale",
      note:
        e.kind !== "lesson"
          ? "only a lesson may have scope factory"
          : `${e.supersedes} is in the tracked factory brain, which changes only through the Operator's own commits`,
    };
  }
  const bad = materialized.files.filter((f) => tracked.has(f.path) || !isLessonPath(f.path));
  for (const f of bad) {
    for (const e of rest) {
      const r = results[e.id];
      if (r && r.status === "write") {
        results[e.id] = {
          status: "stale",
          note: `${f.path} is in the tracked factory brain, which changes only through the Operator's own commits`,
        };
      }
    }
  }
  const files = bad.length > 0 ? [] : materialized.files;
  const settled = (extra: boolean) => (e: ProposedEntry) =>
    settleEntry(e, results[e.id], pathsOf, at, input.decidedBy, extra ? {} : undefined);
  if (files.length > 0) {
    const comments = input.comments?.trim() || undefined;
    await recordBrainDecision(ctx, {
      schemaVersion: 1,
      taskId: ctx.task.id,
      decision: "approved",
      decidedBy: input.decidedBy,
      role: "operator",
      decidedAt: at,
      entryIds: input.chosen.filter((e) => results[e.id]?.status === "write").map((e) => e.id),
      ...(comments !== undefined ? { comments } : {}),
    });
    for (const f of files) await learned.put(f.path, f.text);
  }
  await saveEntries(ctx, input.proposal, input.chosen, settled(files.length > 0));
  await markLessonsLearned(ctx, input.chosen, pathsOf, input6.success ? input6.data : undefined);
  if (files.length > 0) {
    const listed = files.map((f) => f.path);
    await event(ctx, {
      type: "notice",
      step: "learning",
      note: `Factory-scope lessons written to the learned folder: ${listed.join(", ")}`,
      data: { paths: listed },
    });
  }
  return { written: files.length > 0, paths: pathsOf };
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

/** An applied entry `revertBrainChange` left as it is, with how to undo it by hand. */
export type BrainRevertRefusal = {
  entryId: string;
  path: string;
  detail: string;
  /** The git commands to look and to undo it by hand. */
  commands: string[];
};

export type BrainRevertResult =
  | {
      status: "reverted";
      /** Absent when only factory-scope lessons were moved out of the learned folder. */
      mergeSha?: string;
      paths: Record<string, string>;
      /** Entries left applied because their file changed since (design 7.5). */
      refused: BrainRevertRefusal[];
    }
  | { status: "nothing" }
  | {
      status: "refused";
      reason: "changed" | Exclude<BrainApplyRefusal, "stale">;
      detail: string;
      refused: BrainRevertRefusal[];
    };

/** The status line of a brain file, or undefined. */
function statusOf(text: string, path: string): string | undefined {
  if (isDecisionPath(path)) return parseDecision(text, "project", path)?.status || undefined;
  if (isLessonPath(path)) {
    return /^-\s+Status:/im.test(text) ? parseLesson(text, "project", path).status : undefined;
  }
  return undefined;
}

/**
 * Reverses applied entries (design 7.5), never by deleting a file. Under the product's brain
 * lock and through the steps of `applyBrainChange` with the Operator as actor: each applied file
 * is read at the merge commit and at the tip; when they differ (someone edited it since) the
 * entry is left applied and listed in `refused` with the git commands to do it by hand.
 * Otherwise one commit reverses it: an added lesson gets `Status: retired`, an added decision
 * gets `Status: withdrawn (T-NNNN reverted)`, a superseded entry gets its status line back, and
 * an appended line is removed. A factory-scope lesson is moved from the learned folder to
 * `learned/removed/`. The entries become `reverted`.
 */
export async function revertBrainChange(
  ctx: Ctx,
  input: { decidedBy: string; entryIds?: string[]; comments?: string },
): Promise<BrainRevertResult> {
  const { d } = ctx;
  const proposal = await readProposal(ctx);
  if (!proposal) return { status: "nothing" };
  const chosen = proposal.entries.filter(
    (e) =>
      (input.entryIds === undefined || input.entryIds.includes(e.id)) &&
      e.status === "applied" &&
      e.applied !== undefined,
  );
  if (chosen.length === 0) return { status: "nothing" };
  const projectEntries = chosen.filter((e) => e.layer === "project");
  const factoryEntries = chosen.filter((e) => e.layer !== "project");
  if (factoryEntries.length > 0 && !d.learned) {
    throw new Error(
      `${ctx.task.id}: factory-scope entries need the learned brain folder, which is not configured`,
    );
  }
  const lock = await d.locks.acquire(
    { tenantId: ctx.task.tenantId, projectId: ctx.task.projectId },
    "brain",
    d.brainLockWaitMs ?? BRAIN_LOCK_WAIT_MS,
  );
  if (!lock) {
    const detail = `another brain change of ${ctx.task.projectId} is being applied`;
    return { status: "refused", reason: "busy", detail, refused: [] };
  }
  try {
    const comments = input.comments?.trim() || undefined;
    const at = d.now().toISOString();
    let result: BrainRevertResult = { status: "nothing" };
    if (projectEntries.length > 0) {
      result = await revertProjectEntries(ctx, {
        decidedBy: input.decidedBy,
        ...(comments !== undefined ? { comments } : {}),
        proposal,
        chosen: projectEntries,
        at,
      });
      if (result.status === "refused" && result.reason !== "changed") return result;
    }
    if (factoryEntries.length === 0) return result;

    const learned = d.learned as LearnedBrainStore;
    await recordBrainDecision(ctx, {
      schemaVersion: 1,
      taskId: ctx.task.id,
      decision: "reverted",
      decidedBy: input.decidedBy,
      role: "operator",
      decidedAt: at,
      entryIds: factoryEntries.map((e) => e.id),
      ...(comments !== undefined ? { comments } : {}),
    });
    const moved: Record<string, string> = {};
    for (const e of factoryEntries) {
      const path = (e.applied as { path: string }).path;
      // Moves the learned file to `learned/removed/`; a tracked file of the same path is never touched.
      if (isLessonPath(path)) await learned.remove(path);
      moved[e.id] = path;
    }
    await saveEntries(ctx, proposal, factoryEntries, (e) => ({
      ...e,
      status: "reverted",
      statusNote: `Reverted by ${input.decidedBy}; moved out of the learned folder`,
    }));
    await event(ctx, {
      type: "notice",
      step: "learning",
      note: `Factory-scope lessons moved out of the learned folder: ${Object.values(moved).join(", ")}`,
      data: { paths: Object.values(moved) },
    });
    if (result.status === "reverted") return { ...result, paths: { ...result.paths, ...moved } };
    return {
      status: "reverted",
      paths: moved,
      refused: result.status === "refused" ? result.refused : [],
    };
  } finally {
    await lock.release();
  }
}

/** The project part of `revertBrainChange`. Holds the brain lock. */
async function revertProjectEntries(
  ctx: Ctx,
  input: {
    decidedBy: string;
    comments?: string;
    proposal: BrainProposal;
    chosen: ProposedEntry[];
    at: string;
  },
): Promise<BrainRevertResult> {
  const { d } = ctx;
  const id = ctx.task.id;
  const project = await loadProject(ctx);
  const { defaultBranch } = await d.host.inspect(project);
  const repo = project.location;

  // Read and plan first; nothing is written for an entry whose file changed since.
  const texts = new Map<string, string>();
  const ops = new Map<string, BrainFileOp>();
  const tipText = async (path: string) =>
    texts.has(path) ? texts.get(path) : await d.host.readFileAt(project, defaultBranch, path);
  const refused: BrainRevertRefusal[] = [];
  const planned: ProposedEntry[] = [];
  for (const e of input.chosen) {
    const applied = e.applied as NonNullable<ProposedEntry["applied"]>;
    const path = applied.path;
    const mergeSha = applied.mergeSha;
    const refuse = (detail: string, file = path) => {
      refused.push({
        entryId: e.id,
        path: file,
        detail,
        commands: mergeSha
          ? [
              `git -C "${repo}" diff ${mergeSha} ${defaultBranch} -- ${file}`,
              `git -C "${repo}" revert -m 1 ${mergeSha}`,
            ]
          : [
              `git -C "${repo}" log --oneline -- ${file}`,
              `git -C "${repo}" show ${defaultBranch}:${file}`,
            ],
      });
    };
    const unchanged = async (file: string): Promise<string | undefined> => {
      const tip = await d.host.readFileAt(project, defaultBranch, file);
      if (tip === undefined) return undefined;
      if (mergeSha === undefined) return tip;
      const atMerge = await d.host.readFileAt(project, mergeSha, file);
      return atMerge === tip ? tip : undefined;
    };
    const edits: { path: string; text: string; op: BrainFileOp }[] = [];
    if (e.kind === "lesson" || e.kind === "decision") {
      const tip = await unchanged(path);
      if (tip === undefined) {
        refuse(`${path} changed since it was applied`);
        continue;
      }
      const status = e.kind === "lesson" ? "retired" : withdrawnStatus(id);
      edits.push({ path, text: setStatusLine(texts.get(path) ?? tip, status), op: "status_line" });
      if (e.supersedes !== undefined) {
        const target = e.supersedes;
        const targetTip = await unchanged(target);
        const before =
          mergeSha !== undefined
            ? await d.host.readFileAt(project, `${mergeSha}^1`, target)
            : undefined;
        const old = before !== undefined ? statusOf(before, target) : undefined;
        if (targetTip === undefined || old === undefined) {
          refuse(`${target}, which this entry superseded, changed since it was applied`, target);
          continue;
        }
        edits.push({
          path: target,
          text: setStatusLine(texts.get(target) ?? targetTip, old),
          op: "status_line",
        });
      }
    } else {
      const line = e.kind === "glossary_term" ? glossaryLine(e) : conventionLine(e.statement, id);
      const current = await tipText(path);
      const removed = current === undefined ? undefined : removeLine(current, line);
      if (removed === undefined) {
        refuse(`the line this entry added to ${path} changed since it was applied`);
        continue;
      }
      // The op of an edit to the line list of that file: the same level as appending to it.
      edits.push({ path, text: removed, op: "append" });
    }
    for (const edit of edits) {
      texts.set(edit.path, edit.text);
      if (!ops.has(edit.path)) ops.set(edit.path, edit.op);
    }
    planned.push(e);
  }
  for (const r of refused) {
    await saveEntries(
      ctx,
      input.proposal,
      input.chosen.filter((e) => e.id === r.entryId),
      (e) => ({
        ...e,
        statusNote: `Not reverted: ${r.detail}`,
      }),
    );
  }
  if (planned.length === 0) {
    return {
      status: "refused",
      reason: "changed",
      detail: refused.map((r) => r.detail).join("; "),
      refused,
    };
  }

  const files = [...texts.entries()].map(([path, text]) => ({
    path,
    text,
    op: ops.get(path) as BrainFileOp,
  }));
  const settings = learningSettings(d.config);
  let ws: Workspace | undefined;
  try {
    ws = await d.host.ensureWorkspace(project, {
      taskId: brainWorkspaceId(id),
      branch: brainBranchName(id),
    });
    const commit = await d.host.commitFiles(ws, {
      files: files.map((f) => ({ path: f.path, text: f.text })),
      message: brainRevertCommitMessage(id),
      resetToBase: true,
      author: (await commitAuthorFor(ctx, project)).author,
    });
    const gate = decideBrainGate({
      files,
      autoApply: true,
      limits: {
        maxLessonsPerTask: settings.maxLessonsPerTask,
        maxDecisionsPerTask: settings.maxDecisionsPerTask,
      },
    });
    const entryIds = planned.map((e) => e.id);
    const check = brainGateCheck(ctx, {
      headSha: commit.sha,
      baseBranch: defaultBranch,
      entryIds,
      files: files.map((f) => f.path),
      gate,
      at: input.at,
    });
    await recordBrainGate(ctx, check);
    const decision: BrainChangeDecision = {
      schemaVersion: 1,
      taskId: id,
      decision: "reverted",
      decidedBy: input.decidedBy,
      role: "operator",
      decidedAt: input.at,
      entryIds,
      headSha: commit.sha,
      ...(input.comments !== undefined ? { comments: input.comments } : {}),
    };
    const allowed = brainGateAllows({ headSha: commit.sha, actor: "operator", check, decision });
    if (!allowed.allowed) {
      return { status: "refused", reason: "gate", detail: allowed.reason, refused };
    }
    await recordBrainDecision(ctx, decision);
    const merged = await brainMerge(ctx, project, {
      branch: brainBranchName(id),
      expectedHeadSha: commit.sha,
      message: brainRevertMergeMessage(id),
      author: (await commitAuthorFor(ctx, project)).author,
    });
    if (merged.status === "refused") {
      await recordFailure(ctx, {
        kind: "merge_refused",
        step: "learning",
        reason: `merge refused: ${merged.reason}`,
        summary: `Brain revert not merged (${merged.reason}): ${merged.detail}`,
      });
      return { status: "refused", reason: merged.reason, detail: merged.detail, refused };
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
    const pathsOf: Record<string, string> = {};
    for (const e of planned) pathsOf[e.id] = (e.applied as { path: string }).path;
    await saveEntries(ctx, input.proposal, planned, (e) => ({
      ...e,
      status: "reverted",
      statusNote: `Reverted by ${input.decidedBy} in ${merged.mergeSha.slice(0, 12)}`,
    }));
    const listed = files.map((f) => f.path);
    await event(ctx, {
      type: "notice",
      step: "learning",
      note: `Brain revert merged into ${defaultBranch} as ${merged.mergeSha.slice(0, 12)}: ${listed.join(", ")}`,
      data: { mergeSha: merged.mergeSha, paths: listed },
    });
    return { status: "reverted", mergeSha: merged.mergeSha, paths: pathsOf, refused };
  } finally {
    if (ws) {
      await d.host
        .removeWorkspace(project, ws, { deleteBranchIfEmpty: true, deleteBranch: true })
        .catch(() => undefined);
    }
  }
}
