import {
  type CiReport,
  type PreviewDue,
  previewDue,
  type RunState,
  type Spec,
  type TaskState,
} from "@apptoria/core";
import { startOfLocalDay } from "../budget.js";
import { type Ctx, event, loadProject, moveTask } from "../context.js";
import { scopedDiff } from "../handlers/reviewing.js";
import type { Outcome } from "../handlers/types.js";
import type { BuildUnit } from "../handlers/unit.js";
import { detectUi } from "../review/ui-detect.js";
import { requireRunState, updateRunState, without, writeRunState } from "../run-state.js";
import { carryApproval, syncRoundOf } from "../sync/carry.js";
import { growClaim } from "../turns/enter.js";
import { discoverVerification } from "../verify/discover.js";
import { moveToAnalysis, pendingFeedback, sendFeedbackToAnalysis } from "./feedback.js";
import { markRequestUsed, pendingRequest, previewsEnabled } from "./publish.js";

/** Note of the move into review round 1 after the last increment is verified. */
export function reviewingNote(branch: string): string {
  return `Verified. Review round 1. Branch ${branch}`;
}

type Green = { state: RunState; spec: Spec; unit: BuildUnit; report: CiReport };

/**
 * The due rules for a verified unit (milestone 6 design 5.1) with what the task knows: the
 * waiting request, its newest preview, and, for `every_n_tasks` at the last increment, the
 * product counter. The counter is bumped once per task (`previewCounted`); `counted` passes the
 * value when the caller already knows the task was due (the `previewing` handler).
 */
export async function duePreview(
  ctx: Ctx,
  input: { state: RunState; spec: Spec; unit: BuildUnit; counted?: "assume_due" },
): Promise<PreviewDue> {
  const { state, spec, unit } = input;
  const enabled = previewsEnabled(ctx);
  const config = ctx.task.previews;
  const isLast = unit.kind === "increment" && unit.index === spec.increments.length - 1;
  const requested = enabled && (await pendingRequest(ctx)) !== undefined;
  let projectCount: number | undefined;
  if (
    enabled &&
    !requested &&
    config.mode === "every_n_tasks" &&
    unit.kind === "increment" &&
    isLast
  ) {
    if (input.counted === "assume_due") {
      projectCount = config.n;
    } else if (!state.previewCounted) {
      projectCount = await ctx.d.previews?.bumpProjectCounter({
        tenantId: ctx.task.tenantId,
        projectId: ctx.task.projectId,
      });
      await updateRunState(ctx.d.runLog, ctx.ref, (s) => ({ ...s, previewCounted: true }));
    }
  }
  const rows = enabled
    ? ((await ctx.d.previews?.list(ctx.task.tenantId, { taskId: ctx.task.id })) ?? [])
    : [];
  const lastPreviewAt = rows
    .map((r) => r.requestedAt)
    .sort()
    .at(-1);
  // Milestone 8 item 35: `auto` needs the part numbers, the UI detection, and the newest part an
  // earlier preview covered. The preview of this unit itself does not count (re-entry).
  const auto = enabled && !requested && config.mode === "auto" && unit.kind === "increment";
  const lastPreviewPart = auto
    ? Math.max(
        0,
        ...rows
          .filter((r) => r.unitId !== unit.id)
          .map((r) => spec.increments.findIndex((i) => i.id === r.unitId) + 1),
      )
    : 0;
  const hasUi = auto ? await taskHasUi(ctx, { state, spec }) : undefined;
  return previewDue({
    enabled,
    config,
    unit: {
      kind: unit.kind,
      usable: unit.kind === "increment" ? unit.increment.usable : false,
      isLast,
      ...(unit.kind === "increment"
        ? { index: unit.index + 1, total: spec.increments.length }
        : {}),
    },
    ...(hasUi !== undefined ? { hasUi } : {}),
    ...(lastPreviewPart > 0 ? { lastPreviewPart } : {}),
    requested,
    ...(lastPreviewAt !== undefined ? { lastPreviewAt } : {}),
    startOfToday: startOfLocalDay(ctx.d.now()).toISOString(),
    ...(projectCount !== undefined ? { projectCount } : {}),
  });
}

/**
 * Milestone 8 item 35: whether the task changes UI, with the reviewers' detection (`detectUi`)
 * over what the task branch changed since its base. Without a worktree, no UI.
 */
export async function taskHasUi(
  ctx: Ctx,
  input: { state: RunState; spec: Spec },
): Promise<boolean> {
  const ws = input.state.workspace;
  if (!ws) return false;
  const project = await loadProject(ctx);
  const plan = await discoverVerification({
    host: ctx.d.host,
    project,
    workspace: ws,
    pathExists: ctx.d.pathExists,
  });
  const changedPaths = await ctx.d.host.changedFiles(ws, ws.baseSha);
  return detectUi({
    ...(plan.ui !== undefined ? { ui: plan.ui } : {}),
    changedPaths,
    criteria: input.spec.acceptanceCriteria,
  }).hasUi;
}

/**
 * What follows a verified unit (milestone 6 design 4.2): `previewing` when a preview is due and
 * none exists for this unit and commit, else `advance`.
 */
export async function afterGreen(ctx: Ctx, input: Green): Promise<Outcome> {
  const { spec, unit, report } = input;
  const due = await duePreview(ctx, { state: input.state, spec, unit });
  // The due check may have recorded `previewCounted`.
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  if (due.due) {
    const existing = await ctx.d.previews?.find(ctx.ref, unit.id, report.headSha);
    if (existing && existing.status !== "preparing" && due.trigger === "on_demand") {
      // The request is met by the preview of this commit that already exists.
      await markRequestUsed(ctx);
    }
    if (!existing || existing.status === "preparing") {
      await moveTask(
        ctx,
        "verifying",
        "previewing",
        `${unit.kind === "increment" ? "increment" : "fix"} ${unit.id} green; preview due (${due.trigger})`,
      );
      return "continue";
    }
  } else if (
    previewsEnabled(ctx) &&
    ctx.task.previews.mode === "per_milestone" &&
    unit.kind === "increment" &&
    unit.index === spec.increments.length - 1 &&
    !spec.increments.some((i) => i.usable)
  ) {
    await event(ctx, { type: "notice", step: "verify", note: "no usable increment: no preview" });
  }
  return advance(ctx, "verifying", { state, spec, unit });
}

/**
 * The move after a verified unit, from `verifying` or `previewing` (design 4.2). Each branch
 * writes the run state before the move and derives every value from the unit, so a crash
 * between the two is idempotent.
 */
export async function advance(
  ctx: Ctx,
  from: Extract<TaskState, "verifying" | "previewing">,
  input: { state: RunState; spec: Spec; unit: BuildUnit },
): Promise<Outcome> {
  const { state, spec, unit } = input;
  const { runLog } = ctx.d;
  // Milestone 7 design 5.8: what the verified unit changed joins the task's claim.
  await growClaim(ctx, state);
  if (unit.kind === "fix") {
    // Milestone 7 design 6.4: a green sync round with no builder carries the approval.
    const sync = await syncRoundOf(ctx, unit.round);
    if (sync && state.workspace && from === "verifying") {
      const head = (await ctx.d.host.head(state.workspace)).sha;
      if (!sync.builder && sync.syncedHeadSha === head) {
        await carryApproval(ctx, { record: sync, headSha: head });
        return "continue";
      }
      // Design 6.7 step 6: an integration that changed no file of the change also carries.
      if (sync.builder) {
        const delta = await scopedDiff(ctx, state.workspace, unit.round + 1);
        if (delta.diff.files.length === 0) {
          await carryApproval(ctx, { record: sync, headSha: head, emptyDelta: true });
          return "continue";
        }
      }
    }
    // Both round values come from the unit (milestone 2 design 8.4).
    const next = unit.round + 1;
    await writeRunState(runLog, ctx.ref, {
      ...without(state, "fixRound", "lastCiFailure"),
      reviewRound: next,
      attempt: 1,
    });
    await moveTask(
      ctx,
      from,
      "reviewing",
      `Fix for round ${unit.round} verified. Review round ${next}`,
    );
    return "continue";
  }
  // Feedback waiting (design 4.2 step 2), also at the last increment (open point 3).
  if (state.feedbackResume && state.pendingFeedback !== undefined) {
    // A crash after the run state was written and before the move: move again.
    return moveToAnalysis(ctx, from, state.round + 1, state.consumedFeedback?.slice(-1) ?? []);
  }
  // Read whenever a preview store is wired: an entry recorded while previews were on still counts.
  if (ctx.d.previews) {
    const pending = await pendingFeedback(ctx, state);
    if (pending.length > 0) {
      return sendFeedbackToAnalysis(ctx, from, { state, spec, unit, pending });
    }
  }
  if (unit.index + 1 < spec.increments.length) {
    await writeRunState(runLog, ctx.ref, {
      ...without(state, "lastCiFailure"),
      incrementIndex: unit.index + 1,
      attempt: 1,
    });
    await moveTask(ctx, from, "building", `increment ${unit.id} green`);
    return "continue";
  }
  await writeRunState(runLog, ctx.ref, { ...without(state, "lastCiFailure"), reviewRound: 1 });
  await moveTask(ctx, from, "reviewing", reviewingNote(state.workspace?.branch ?? ""));
  return "continue";
}
