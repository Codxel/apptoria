import { createHash } from "node:crypto";
import {
  type PlanApproval,
  PlanApprovalSchema,
  planDisplayTitle,
  type RunState,
} from "@apptoria/core";
import { type Ctx, event, moveTask } from "../context.js";
import { reviewingNote } from "../preview/advance.js";
import { markTaskPreviewsRemoved } from "../preview/cleanup.js";
import { planReasons } from "../preview/feedback.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { enterBuild } from "../turns/enter.js";
import { releaseAndPromote } from "../turns/promote.js";
import { readApproval, readSpec, requireAnalysis } from "./load.js";
import { paths } from "./paths.js";
import type { Outcome } from "./types.js";

export type PlanDecision = {
  decision: "approved" | "refine" | "cancelled";
  comments?: string;
  decidedBy: string;
  role: "operator" | "user";
};

async function currentPlan(ctx: Ctx) {
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const analysis = await requireAnalysis(ctx, state.round);
  const spec = await readSpec(ctx);
  const md = await ctx.d.runLog.readText(ctx.ref, paths.planInternal);
  if (md === undefined) throw new Error(`${ctx.task.id} has no plan.internal.md`);
  const reasons = await planReasons(ctx, state, analysis, spec);
  return { state, md, reasons, sha: createHash("sha256").update(md).digest("hex") };
}

async function recordApproval(ctx: Ctx, approval: PlanApproval): Promise<void> {
  const doc = PlanApprovalSchema.parse(approval);
  await ctx.d.runLog.writeJson(ctx.ref, paths.approval, doc, "internal");
  await ctx.d.runLog.appendLine(ctx.ref, paths.approvals, JSON.stringify(doc));
}

function resetBuildCursor(state: RunState): RunState {
  return { ...without(state, "lastCiFailure", "blockedFrom"), incrementIndex: 0, attempt: 1 };
}

/**
 * After a plan approval (milestone 6 design 9.3): without `feedbackResume` the build starts at the
 * first increment, as before. With it, the built increments are kept: the build goes on at the
 * first increment not built, or to review round 1 when every increment is built. `feedbackResume`
 * is removed only after the move, so a crash in between repeats the same move.
 *
 * Every move into `building` passes the turn check (milestone 7 design 5.4): the task may wait in
 * `awaiting_turn` instead. The branch to `reviewing` only updates the claim.
 */
/**
 * Milestone 8 item 32: an approved plan whose goal differs from the task title gives the task its
 * display title. The original title stays in the task record, `task.json`, and the audit log; the
 * branch name does not change. Idempotent.
 */
async function followPlanTitle(ctx: Ctx): Promise<void> {
  const spec = await readSpec(ctx);
  const shown = planDisplayTitle(ctx.task.title, spec.goal);
  if (shown === undefined || shown === ctx.task.displayTitle) return;
  const record = await ctx.d.store.patchTask(ctx.task.tenantId, ctx.task.id, {
    displayTitle: shown,
  });
  ctx.task = record.task;
  await event(ctx, {
    type: "notice",
    step: "plan",
    note: `Title shown from the plan: ${shown} (task title: ${record.task.title})`,
  });
}

async function resumeAfterPlan(
  ctx: Ctx,
  state: RunState,
  from: "plan_ready" | "plan_review",
  note: string,
): Promise<void> {
  await followPlanTitle(ctx);
  if (!state.feedbackResume) {
    await enterBuild(ctx, { kind: "build", from, note }, resetBuildCursor);
    return;
  }
  const spec = await readSpec(ctx);
  const builtCount = state.feedbackResume.builtCount;
  const cursor = (s: RunState): RunState => ({
    ...without(s, "lastCiFailure", "blockedFrom"),
    incrementIndex: builtCount,
    attempt: 1,
  });
  if (builtCount < spec.increments.length) {
    await enterBuild(
      ctx,
      { kind: "build", from, note: `${note}; ${builtCount} increment(s) already built` },
      cursor,
    );
  } else {
    await enterBuild(ctx, { kind: "claim_only" }, cursor);
    const now = await requireRunState(ctx.d.runLog, ctx.ref);
    await writeRunState(ctx.d.runLog, ctx.ref, { ...cursor(now), reviewRound: 1 });
    await moveTask(ctx, from, "reviewing", reviewingNote(state.workspace?.branch ?? ""));
  }
  const after = await requireRunState(ctx.d.runLog, ctx.ref);
  await writeRunState(ctx.d.runLog, ctx.ref, without(after, "feedbackResume"));
}

/** plan_ready: approval rules in code; no reason means automatic approval. */
export async function handlePlanReady(ctx: Ctx): Promise<Outcome> {
  const { state, reasons, sha } = await currentPlan(ctx);
  const existing = await readApproval(ctx);
  const autoDone = existing?.planVersion === state.planVersion && existing.decision === "auto";
  if (!autoDone && reasons.length > 0) {
    await moveTask(ctx, "plan_ready", "plan_review", reasons.join(", "));
    return "continue";
  }
  if (!autoDone) {
    await recordApproval(ctx, {
      schemaVersion: 1,
      audience: "internal",
      taskId: ctx.task.id,
      planVersion: state.planVersion,
      planSha256: sha,
      required: false,
      reasons: [],
      decision: "auto",
      decidedBy: "system",
      role: "system",
      decidedAt: ctx.d.now().toISOString(),
    });
    const spec = await readSpec(ctx);
    await ctx.d.notifier.notify({
      taskId: ctx.task.id,
      level: "info",
      message: `Plan v${state.planVersion} approved automatically (no approval rule applies): ${spec.goal} See ${paths.planInternal} in the run folder.`,
    });
  }
  await resumeAfterPlan(ctx, state, "plan_ready", "plan approved automatically");
  return "continue";
}

/** plan_review: the requester approves, asks to keep refining, or cancels. */
export async function handlePlanReview(ctx: Ctx): Promise<Outcome> {
  const { state, md, reasons } = await currentPlan(ctx);
  const existing = await readApproval(ctx);
  if (existing?.planVersion === state.planVersion && existing.decision !== "auto") {
    // A decision was recorded before a crash: apply it.
    await applyDecision(ctx, existing.decision, existing.comments, existing.decidedBy);
    return existing.decision === "cancelled" ? "park" : "continue";
  }
  const reply = await ctx.d.channel.reviewPlan({
    task: ctx.task,
    planInternalMd: md,
    approval: { required: true, reasons },
  });
  if (reply.kind === "deferred") return "park";
  await decidePlanNow(ctx, {
    decision: reply.decision,
    ...(reply.comments !== undefined ? { comments: reply.comments } : {}),
    decidedBy: ctx.d.env.operator,
    role: "operator",
  });
  return reply.decision === "cancelled" ? "park" : "continue";
}

/** Records a plan decision for the current plan version and moves the task. */
export async function decidePlanNow(ctx: Ctx, input: PlanDecision): Promise<void> {
  const record = await ctx.d.store.get(ctx.task.tenantId, ctx.task.id);
  if (record?.state !== "plan_review") {
    throw new Error(`${ctx.task.id} is not in plan review (state ${record?.state ?? "unknown"})`);
  }
  const comments = input.comments?.trim();
  if (input.decision === "refine" && !comments) {
    throw new Error("Keep refining needs comments");
  }
  const { state, reasons, sha } = await currentPlan(ctx);
  await recordApproval(ctx, {
    schemaVersion: 1,
    audience: "internal",
    taskId: ctx.task.id,
    planVersion: state.planVersion,
    planSha256: sha,
    required: true,
    reasons,
    decision: input.decision,
    ...(comments ? { comments } : {}),
    decidedBy: input.decidedBy,
    role: input.role,
    decidedAt: ctx.d.now().toISOString(),
  });
  await applyDecision(ctx, input.decision, comments, input.decidedBy);
}

async function applyDecision(
  ctx: Ctx,
  decision: PlanApproval["decision"],
  comments: string | undefined,
  decidedBy: string,
): Promise<void> {
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  switch (decision) {
    case "approved":
    case "auto":
      await resumeAfterPlan(
        ctx,
        state,
        "plan_review",
        `plan v${state.planVersion} approved by ${decidedBy}`,
      );
      return;
    case "refine":
      await writeRunState(ctx.d.runLog, ctx.ref, {
        ...state,
        pendingFeedback: comments ?? "Keep refining",
      });
      await moveTask(ctx, "plan_review", "analyzing", "keep refining");
      return;
    case "cancelled":
      await moveTask(ctx, "plan_review", "cancelled", `Cancelled by ${decidedBy}`);
      await markTaskPreviewsRemoved(ctx, "cancelled");
      // A plan under review after its build started holds files (milestone 7 design 5.3).
      await releaseAndPromote(ctx, "cancelled");
      if (state.workspace) {
        const project = await ctx.d.projects.get({
          tenantId: ctx.task.tenantId,
          projectId: ctx.task.projectId,
        });
        if (project) {
          await ctx.d.host.removeWorkspace(project, state.workspace, { deleteBranchIfEmpty: true });
        }
      }
      return;
  }
}
