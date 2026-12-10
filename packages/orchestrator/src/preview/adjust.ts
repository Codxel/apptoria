import {
  applyAdjust,
  type PlanAdjustRecord,
  PlanAdjustRecordSchema,
  type RunState,
  type Spec,
  SpecSchema,
  type TaskState,
} from "@apptoria/core";
import { adjustCall, validateAdjust } from "@apptoria/machines";
import {
  block,
  budgetLimitNote,
  type Ctx,
  ensureWorkspace,
  event,
  finishStep,
  gate,
  leakOptions,
  moveTask,
  runStep,
} from "../context.js";
import { supervisorTools, writePlanRenderings } from "../handlers/analyzing.js";
import { requireAnalysis } from "../handlers/load.js";
import { paths } from "../handlers/paths.js";
import type { Outcome } from "../handlers/types.js";
import { taskBrainView } from "../learning/brain-view.js";
import { projectMapFor } from "../project-map.js";
import { renderSpecMarkdown } from "../render/spec-md.js";
import { without, writeRunState } from "../run-state.js";

/** Run-log folder of the adjust of plan version `n` (milestone 8 item 20). */
export const adjustFolder = (n: number) => `01-spec/adjust/v${n}`;
const adjustRecordPath = (n: number) => `${adjustFolder(n)}/adjust.json`;
const specAfterPath = (n: number) => `${adjustFolder(n)}/spec-after.json`;

export type AdjustResult =
  /** The plan was adjusted and the task moved on: return the outcome. */
  | { kind: "done"; outcome: Outcome }
  /** The task was blocked or deferred by the budget gate. */
  | { kind: "park" }
  /** The full plan step runs, as before milestone 8. */
  | { kind: "full" };

const sameRefs = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((r, i) => r === b[i]);

async function readRecord(ctx: Ctx, planVersion: number) {
  const parsed = PlanAdjustRecordSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, adjustRecordPath(planVersion)),
  );
  return parsed.success ? parsed.data : undefined;
}

/**
 * The bounded replan for preview feedback (milestone 8 item 20). Before the full plan step, one
 * supervisor call gets the current spec, the built increments, and the comments, and returns at
 * most 2 new increments with their criteria or edits of increments not built yet. An adjusted
 * plan becomes the next plan version with the plan renderings, and the task goes through
 * `analyzing` to `plan_ready`, where the approval rules of a plan updated by feedback apply. When
 * the answer asks for the full replan, fails the checks twice, or the call fails, `full` is
 * returned and the caller runs the full plan step as before. Re-entrant: one record per plan
 * version and feedback set.
 */
export async function adjustForFeedback(
  ctx: Ctx,
  from: Extract<TaskState, "verifying" | "previewing">,
  input: {
    state: RunState;
    spec: Spec;
    builtCount: number;
    refs: string[];
    feedback: string;
  },
): Promise<AdjustResult> {
  const { state, spec, builtCount, refs } = input;
  const { runLog } = ctx.d;
  const version = state.planVersion;
  const previous = await readRecord(ctx, version);
  if (previous && sameRefs(previous.refs, refs)) {
    if (previous.status !== "applied") return { kind: "full" };
    const saved = SpecSchema.safeParse(await runLog.readJson(ctx.ref, specAfterPath(version)));
    if (!saved.success) return { kind: "full" };
    return { kind: "done", outcome: await finish(ctx, from, { ...input, next: saved.data }) };
  }

  const record = async (
    status: PlanAdjustRecord["status"],
    reason: string | undefined,
  ): Promise<void> => {
    const doc = PlanAdjustRecordSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      planVersion: version,
      refs,
      builtCount,
      status,
      ...(reason !== undefined ? { reason } : {}),
      createdAt: ctx.d.now().toISOString(),
    });
    await runLog.writeJson(ctx.ref, adjustRecordPath(version), doc, "internal");
  };
  const full = async (status: "full_replan" | "failed", reason: string): Promise<AdjustResult> => {
    await record(status, reason);
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Feedback ${refs.join(", ")}: the full plan step runs (${reason})`,
      data: { adjust: status },
    });
    return { kind: "full" };
  };

  const allowed = await gate(ctx, from, { step: "adjust" });
  if (!allowed.ok) return { kind: "park" };
  const { ws } = await ensureWorkspace(ctx);
  const projectMap = await projectMapFor(ctx, ws);
  const folder = adjustFolder(version);
  const call = adjustCall({
    task: ctx.task,
    spec,
    planVersion: version,
    builtCount,
    feedback: input.feedback,
    ...(projectMap !== undefined ? { projectMap } : {}),
    brain: await taskBrainView(ctx, ws, "supervisor"),
    cwd: ws.path,
    factoryBrainDir: ctx.d.factoryBrainDir,
    ...supervisorTools(ctx, ws),
    validate: (output) =>
      validateAdjust(output, { spec, builtCount, leakOptions: leakOptions(ctx) }),
  });
  const { result } = await runStep(ctx, call, { folder, remainingUsd: allowed.remainingUsd });
  if (!result.ok) {
    await finishStep(ctx, folder, call, result);
    if (result.reason === "budget_exceeded") {
      await block(ctx, from, await budgetLimitNote(ctx, from, "adjust"));
      return { kind: "park" };
    }
    const why =
      result.reason === "validation"
        ? `the adjusted plan did not pass the checks twice (${result.errors.slice(0, 3).join("; ")})`
        : `the adjust call ended with ${result.reason}`;
    return full("failed", why);
  }
  if (result.output.needsFullReplan) {
    await finishStep(ctx, folder, call, result);
    return full("full_replan", result.output.reason);
  }
  const applied = applyAdjust(spec, result.output, builtCount);
  if (applied.problems.length > 0) {
    await finishStep(ctx, folder, call, result);
    return full("failed", applied.problems.slice(0, 3).join("; "));
  }
  const next = SpecSchema.parse(applied.spec);
  // Artifacts before metas: the spec of this version, the adjusted spec, the record.
  if ((await runLog.readJson(ctx.ref, paths.specVersion(version))) === undefined) {
    await runLog.writeJson(ctx.ref, paths.specVersion(version), spec, "internal");
  }
  await runLog.writeJson(ctx.ref, specAfterPath(version), next, "internal");
  await record("applied", result.output.reason);
  await finishStep(ctx, folder, call, result);
  return { kind: "done", outcome: await finish(ctx, from, { ...input, next }) };
}

/**
 * Makes the adjusted spec the next plan version: the spec, the renderings, the run state (the
 * feedback taken, the built increments kept), then the move to `analyzing` with the plan made.
 */
async function finish(
  ctx: Ctx,
  from: Extract<TaskState, "verifying" | "previewing">,
  input: { state: RunState; spec: Spec; builtCount: number; refs: string[]; next: Spec },
): Promise<Outcome> {
  const { state, builtCount, refs, next } = input;
  const { runLog } = ctx.d;
  if ((await runLog.readJson(ctx.ref, paths.specVersion(state.planVersion))) === undefined) {
    await runLog.writeJson(ctx.ref, paths.specVersion(state.planVersion), input.spec, "internal");
  }
  await runLog.writeJson(ctx.ref, paths.spec, next, "internal");
  await runLog.writeText(ctx.ref, paths.specMd, renderSpecMarkdown(next), "internal");
  const planVersion = state.planVersion + 1;
  const consumed = new Set(state.consumedFeedback ?? []);
  const nextState: RunState = {
    ...without(state, "lastCiFailure", "pendingFeedback"),
    feedbackResume: { builtCount },
    consumedFeedback: [...(state.consumedFeedback ?? []), ...refs.filter((r) => !consumed.has(r))],
    attempt: 1,
    planVersion,
    roundStatus: "planned",
  };
  const analysis = await requireAnalysis(ctx, state.round);
  await writePlanRenderings(ctx, nextState, analysis, next, planVersion);
  await writeRunState(runLog, ctx.ref, nextState);
  const list = refs.join(", ");
  await moveTask(
    ctx,
    from,
    "analyzing",
    `Feedback ${list} on a preview: plan adjusted (v${planVersion})`,
  );
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `Feedback ${list} adjusted the plan (v${planVersion}) without a full replan. The plan approval rules apply to it as to any updated plan.`,
  });
  return "continue";
}
