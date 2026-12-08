import {
  type DecisionRisk,
  type MergeDecision,
  MergeDecisionSchema,
  type TaskRecord,
  type TaskState,
  type Verdict,
  VerdictSchema,
} from "@apptoria/core";
import { type Ctx, event, loadProject, moveTask } from "../context.js";
import { recordFailure } from "../learning/failures.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { decisionRisk, type MergeRefusal, mergeAndClose, recordDecision } from "./merge.js";
import { paths } from "./paths.js";
import { readVerdict } from "./reviewing.js";
import { classifyByRulesOnly, readGateCheck, readRisk } from "./risk.js";

/** A `merge_refused` failure record (milestone 5 design 5.1); the detail goes to the summary only. */
export async function recordMergeRefused(
  ctx: Ctx,
  reason: MergeRefusal,
  detail: string,
): Promise<void> {
  await recordFailure(ctx, {
    kind: "merge_refused",
    reason: `merge refused: ${reason}`,
    summary: `Merge refused (${reason}): ${detail}`,
  });
}

/** States an Operator decision applies to (milestone 3 design section 7, milestone 4 7.3 and 7.4). */
export const DECISION_STATES: ReadonlySet<TaskState> = new Set(["risk", "human_review"]);

/** Who decided, and optional comments. */
export type OperatorDecisionInput = { decidedBy: string; comments?: string };

export type ApproveRefusal = "not_approved" | MergeRefusal;

/** Where `approveChange` left the task. A refusal changed nothing but the note. */
export type ApproveResult =
  | {
      status: "merged" | "already_merged";
      baseBranch: string;
      mergeSha: string;
      record: TaskRecord;
    }
  | { status: "refused"; reason: ApproveRefusal; detail: string; record: TaskRecord };

/** The current state, which must be one a decision applies to. */
async function requireDecisionState(ctx: Ctx, verb: string): Promise<TaskRecord> {
  const record = await ctx.d.store.get(ctx.task.tenantId, ctx.task.id);
  if (!record) throw new Error(`Task ${ctx.task.id} not found`);
  if (!DECISION_STATES.has(record.state)) {
    throw new Error(
      `${ctx.task.id} is not waiting for your review (state ${record.state}); only a task at risk or human_review can be ${verb}`,
    );
  }
  return record;
}

async function readDecision(ctx: Ctx): Promise<MergeDecision | undefined> {
  const parsed = MergeDecisionSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.decision),
  );
  return parsed.success ? parsed.data : undefined;
}

/** The task record after a change. */
async function current(ctx: Ctx): Promise<TaskRecord> {
  const record = await ctx.d.store.get(ctx.task.tenantId, ctx.task.id);
  if (!record) throw new Error(`Task ${ctx.task.id} not found`);
  return record;
}

/** The latest verdict at or below `round`. */
async function latestVerdict(ctx: Ctx, round: number): Promise<Verdict | undefined> {
  for (let n = round; n >= 1; n--) {
    const verdict = await readVerdict(ctx, n);
    if (verdict) return verdict;
  }
  return undefined;
}

/** The recorded risk of `headSha`, or null when there is none (milestone 3 runs). */
async function recordedRisk(ctx: Ctx, headSha: string): Promise<DecisionRisk | null> {
  const risk = await readRisk(ctx);
  if (risk?.headSha === headSha) return decisionRisk(risk, await readGateCheck(ctx));
  return null;
}

/**
 * `apptoria approve` (milestone 3 design section 7, milestone 4 7.3): checks the verdict, the
 * branch tip, and the worktree, records the decision with the risk, and merges through
 * `mergeAndClose`. A task at `risk` that was not classified yet is classified by the rules
 * only (7.4), so the record always names a risk. An Operator approval merges at any level. A
 * refused merge leaves the task at `human_review` with the reason in its note. A rerun after a
 * crash finds the merge done (`already_merged`) and finishes the moves. Run under the task lock;
 * the caller continues the run to `done`.
 */
export async function approveNow(ctx: Ctx, input: OperatorDecisionInput): Promise<ApproveResult> {
  const record = await requireDecisionState(ctx, "approved");
  const { d } = ctx;
  const state = await requireRunState(d.runLog, ctx.ref);
  const ws = state.workspace;
  if (!ws) throw new Error(`${ctx.task.id} has no worktree recorded in run.json`);
  const project = await loadProject(ctx);

  const refuse = async (reason: ApproveRefusal, detail: string): Promise<ApproveResult> => {
    const note = `Approve refused (${reason}): ${detail}`;
    if (reason !== "not_approved") await recordMergeRefused(ctx, reason, detail);
    await d.store.patchTask(ctx.task.tenantId, ctx.task.id, { note });
    await event(ctx, { type: "notice", note, data: { by: input.decidedBy, reason } });
    return { status: "refused", reason, detail, record: await current(ctx) };
  };

  const round = state.reviewRound ?? 1;
  const verdict = await readVerdict(ctx, round);
  if (verdict?.decision !== "approve") {
    return refuse("not_approved", `the verdict of review round ${round} is not an approval`);
  }
  const tip = await d.host.branchSha(project, ws.branch);
  if (tip !== undefined && tip !== verdict.headSha) {
    return refuse("branch_moved", `${ws.branch} is at ${tip}, not the reviewed ${verdict.headSha}`);
  }
  const worktree = tip !== undefined && d.pathExists(ws.path);
  if (worktree) {
    const head = await d.host.head(ws);
    if (!head.clean) {
      return refuse(
        "dirty",
        `the task worktree has uncommitted changes: ${head.dirtyFiles.join(", ")}`,
      );
    }
  }

  let risk = await recordedRisk(ctx, verdict.headSha);
  if (risk === null && worktree) {
    const classified = await classifyByRulesOnly(ctx, { project, ws, verdict, round });
    risk = decisionRisk(classified.risk, classified.check);
  }
  if (risk === null) {
    // A rerun after the worktree was removed: the earlier record of this head has the risk.
    const previous = await readDecision(ctx);
    if (previous?.headSha === verdict.headSha) risk = previous.risk;
  }

  const comments = input.comments?.trim() || undefined;
  const decision: MergeDecision = {
    schemaVersion: 1,
    taskId: ctx.task.id,
    decision: "approved",
    decidedBy: input.decidedBy,
    role: "operator",
    decidedAt: d.now().toISOString(),
    headSha: verdict.headSha,
    ...(comments !== undefined ? { comments } : {}),
    risk,
  };
  if (record.state === "risk") {
    await moveTask(ctx, "risk", "human_review", `Approved by ${input.decidedBy}`);
  }
  const merged = await mergeAndClose(ctx, { actor: "operator", from: "human_review", decision });
  if (merged.status === "refused") return refuse(merged.reason, merged.detail);
  return {
    status: merged.status,
    baseBranch: merged.baseBranch,
    mergeSha: merged.mergeSha,
    record: await current(ctx),
  };
}

/** One change per paragraph of the comments (paragraphs are separated by a blank line). */
export function commentParagraphs(comments: string): string[] {
  return comments
    .split(/\r?\n\s*\r?\n/)
    .map((p) => p.trim())
    .filter((p) => p !== "");
}

/**
 * `apptoria reject --comments` (design section 7): records the decision with the risk of the head
 * when one was classified, writes the Operator's
 * change request as `verdict-<N+1>.json`, starts a fresh approval cycle, and moves
 * `risk -> human_review -> building`. The builder runs fix unit `R<N+1>`; review round `N+2`
 * runs every applicable reviewer fresh. Run under the task lock; the caller continues the run.
 */
export async function rejectNow(ctx: Ctx, input: OperatorDecisionInput): Promise<TaskRecord> {
  const record = await requireDecisionState(ctx, "rejected");
  const comments = input.comments?.trim() ?? "";
  const changes = commentParagraphs(comments);
  if (changes.length === 0) throw new Error("Rejecting needs comments: what should change");
  const { d } = ctx;
  const state = await requireRunState(d.runLog, ctx.ref);
  const round = state.reviewRound ?? 1;
  const project = await loadProject(ctx);
  const tip = state.workspace ? await d.host.branchSha(project, state.workspace.branch) : undefined;
  const headSha = tip ?? (await latestVerdict(ctx, round))?.headSha ?? "";

  await recordDecision(ctx, {
    schemaVersion: 1,
    taskId: ctx.task.id,
    decision: "changes_requested",
    decidedBy: input.decidedBy,
    role: "operator",
    decidedAt: d.now().toISOString(),
    headSha,
    comments,
    risk: await recordedRisk(ctx, headSha),
  });
  const next = round + 1;
  const verdict: Verdict = VerdictSchema.parse({
    schemaVersion: 1,
    taskId: ctx.task.id,
    round: next,
    headSha,
    decision: "changes_requested",
    decidedBy: "operator",
    changes: changes.map((instruction) => ({ instruction })),
    waived: [],
    outOfScope: [],
    reasoning: `Changes requested by ${input.decidedBy} after reviewing the approved change`,
  });
  await d.runLog.writeJson(ctx.ref, paths.verdict(next), verdict, "internal");
  for (const change of changes) {
    await recordFailure(ctx, {
      kind: "operator_rejected",
      reason: change,
      summary: `Change requested by the Operator: ${change}`,
    });
  }
  await writeRunState(d.runLog, ctx.ref, {
    ...without(state, "lastCiFailure", "blockedFrom"),
    reviewRound: next,
    fixRound: next,
    attempt: 1,
    cycleBase: next,
  });
  if (record.state === "risk") {
    await moveTask(ctx, "risk", "human_review", `Changes requested by ${input.decidedBy}`);
  }
  await moveTask(
    ctx,
    "human_review",
    "building",
    `Changes requested by ${input.decidedBy}: ${changes.length} items`,
  );
  return current(ctx);
}
