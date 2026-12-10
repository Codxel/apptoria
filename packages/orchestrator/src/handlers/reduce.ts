import { createHash } from "node:crypto";
import {
  applyReduce,
  PlanApprovalSchema,
  type PlanReduceRecord,
  PlanReduceRecordSchema,
  type RunState,
  type ShrunkIncrement,
  type Spec,
  SpecSchema,
  type TaskRecord,
  type TaskState,
} from "@apptoria/core";
import { reduceCall, validateReduce } from "@apptoria/machines";
import { checkLimits, computeCost, dailyCapUsd, dailyGate, startOfLocalDay } from "../budget.js";
import { type Ctx, ensureWorkspace, event, finishStep, leakOptions, runStep } from "../context.js";
import { taskBrainView } from "../learning/brain-view.js";
import { recordInstruction } from "../operator.js";
import { projectMapFor } from "../project-map.js";
import { renderSpecMarkdown } from "../render/spec-md.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { supervisorTools, writePlanRenderings } from "./analyzing.js";
import { readApproval, readSpec, requireAnalysis } from "./load.js";
import { paths } from "./paths.js";
import { unitStartSha } from "./verifying.js";

/** Run-log folder of the reduction of plan version `n` (decision 0030). */
export const reduceFolder = (n: number) => `01-spec/reduce/v${n}`;
const reduceRecordPath = (n: number) => `${reduceFolder(n)}/reduce.json`;

/** `apptoria resume T-NNNN --reduce-scope "<text>"`. */
export type ReduceScopeInput = { text: string; by: string };

export type ReduceScopeResult = {
  /** The approved plan version that was reduced, and the version it became. */
  fromVersion: number;
  planVersion: number;
  /** Increments built and kept as they are. */
  built: { id: string; title: string }[];
  dropped: { id: string; title: string }[];
  shrunk: ShrunkIncrement[];
  droppedCriteria: string[];
  /** True when every increment left is built: the task goes on to review. */
  toReview: boolean;
};

/** Thrown when the plan cannot be reduced; the task and its plan stay as they were. */
export class ReduceScopeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReduceScopeRefusedError";
  }
}

/** The states a task is blocked from while its approved plan still has increments to build. */
const BUILD_STATES: ReadonlySet<TaskState> = new Set(["building", "verifying", "previewing"]);

/**
 * How many increments of the plan are built and therefore frozen: those before the current one,
 * plus the current one when it was verified (blocked while previewing) or already has a commit.
 */
async function builtIncrementCount(ctx: Ctx, state: RunState, spec: Spec): Promise<number> {
  const index = state.incrementIndex;
  const current = spec.increments[index];
  if (!current) return spec.increments.length;
  if (state.blockedFrom === "previewing") return index + 1;
  const ws = state.workspace;
  const start = await unitStartSha(ctx, current.id);
  if (!ws || start === undefined) return index;
  const commits = await ctx.d.host.commitsSince(ws, start).catch(() => []);
  return commits.length > 0 ? index + 1 : index;
}

/** What is left of the task budget and of the day for the reduce call, or why it cannot run. */
async function reduceBudget(ctx: Ctx): Promise<number> {
  const cost = await computeCost(ctx.d.runLog, ctx.ref, ctx.task);
  const check = checkLimits(cost, ctx.d.config, { taskId: ctx.task.id, steps: "adjust" });
  if (!check.ok) {
    const add = check.reserve
      ? ` Add budget in the same command: apptoria resume ${ctx.task.id} --add-budget ${check.reserve.addUsd.toFixed(2)} --reduce-scope "<text>"`
      : "";
    throw new ReduceScopeRefusedError(`Not enough budget to reduce the plan: ${check.note}.${add}`);
  }
  const taskLeft = ctx.task.budgetUsd - cost.totalUsd;
  const cap = dailyCapUsd(ctx.d.config, ctx.d.env);
  if (cap === undefined || !ctx.d.ledger) return taskLeft;
  const today = await ctx.d.ledger.total({
    tenantId: ctx.task.tenantId,
    since: startOfLocalDay(ctx.d.now()).toISOString(),
  });
  const daily = dailyGate(today, cap);
  if (!daily.ok) throw new ReduceScopeRefusedError(`${daily.note}; try again after midnight`);
  return Math.min(taskLeft, daily.remainingUsd);
}

/**
 * Reduces the approved plan of a blocked task (decision 0030), under the task lock. One
 * supervisor call (mode `reduce`) proposes the smaller plan from the current one and the
 * Operator's words; `applyReduce` checks it in code (built increments frozen, the others only
 * dropped or shrunk, nothing added), with one retry that explains the problems. The result is
 * the next plan version with its renderings, recorded with the Operator's words, and approved
 * by that same request: it only reduces a plan the Operator already approved, so no new plan
 * approval is asked. The task stays blocked; the caller resumes it as a normal resume does.
 * Throws `ReduceScopeRefusedError` and leaves the task and its plan as they were (the cost of a
 * call that ran is recorded) when the task has no approved plan with increments left to build,
 * the budget does not fit, or the answer breaks a rule twice.
 */
export async function reduceScopeNow(
  ctx: Ctx,
  record: TaskRecord,
  input: ReduceScopeInput,
): Promise<ReduceScopeResult> {
  const id = ctx.task.id;
  const text = input.text.trim();
  if (text === "")
    throw new ReduceScopeRefusedError("Say what to leave out: --reduce-scope needs a text");
  if (record.state !== "blocked") {
    throw new ReduceScopeRefusedError(
      `${id} is ${record.state}; --reduce-scope works on a stopped (blocked) task with an approved plan`,
    );
  }
  const { runLog } = ctx.d;
  const state = await requireRunState(runLog, ctx.ref);
  const approval = await readApproval(ctx);
  const approved =
    state.planVersion > 0 &&
    approval?.planVersion === state.planVersion &&
    (approval.decision === "approved" || approval.decision === "auto");
  if (!approved || !approval) {
    throw new ReduceScopeRefusedError(
      `${id} has no approved plan to reduce. Before approval, change the plan with: apptoria plan ${id} --refine "<comments>"`,
    );
  }
  if (state.fixRound !== undefined || !state.blockedFrom || !BUILD_STATES.has(state.blockedFrom)) {
    throw new ReduceScopeRefusedError(
      `Every part of the plan of ${id} is built; there is nothing left to reduce. Resume it, or cancel it`,
    );
  }
  const spec = await readSpec(ctx);
  const builtCount = await builtIncrementCount(ctx, state, spec);
  if (builtCount >= spec.increments.length) {
    throw new ReduceScopeRefusedError(
      `Every part of the plan of ${id} is built; there is nothing left to reduce. Resume it, or cancel it`,
    );
  }
  const remainingUsd = await reduceBudget(ctx);

  const version = state.planVersion;
  const folder = reduceFolder(version);
  const writeRecord = async (
    doc: Omit<PlanReduceRecord, "schemaVersion" | "taskId" | "createdAt">,
  ) =>
    runLog.writeJson(
      ctx.ref,
      reduceRecordPath(version),
      PlanReduceRecordSchema.parse({
        schemaVersion: 1,
        taskId: id,
        ...doc,
        createdAt: ctx.d.now().toISOString(),
      }),
      "internal",
    );
  const { ws } = await ensureWorkspace(ctx);
  const projectMap = await projectMapFor(ctx, ws);
  const call = reduceCall({
    task: ctx.task,
    spec,
    planVersion: version,
    builtCount,
    text,
    ...(projectMap !== undefined ? { projectMap } : {}),
    brain: await taskBrainView(ctx, ws, "supervisor"),
    cwd: ws.path,
    factoryBrainDir: ctx.d.factoryBrainDir,
    ...supervisorTools(ctx, ws),
    validate: (output) =>
      validateReduce(output, { spec, builtCount, leakOptions: leakOptions(ctx) }),
  });
  const { result } = await runStep(ctx, call, { folder, remainingUsd });
  await finishStep(ctx, folder, call, result);
  const applied = result.ok ? applyReduce(spec, result.output, builtCount) : undefined;
  if (!result.ok || !applied || applied.problems.length > 0) {
    const why = !result.ok
      ? result.reason === "validation"
        ? `the reduced plan broke the rules twice (${result.errors.slice(0, 3).join("; ")})`
        : `the call ended with ${result.reason}`
      : `the reduced plan broke the rules (${(applied?.problems ?? []).slice(0, 3).join("; ")})`;
    await writeRecord({
      planVersion: version,
      status: "refused",
      text,
      by: input.by,
      builtCount,
      dropped: [],
      shrunk: [],
      droppedCriteria: [],
      reason: why,
    });
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Scope not reduced: ${why}. Plan v${version} stays as it was`,
      data: { reduceScope: "refused", text },
    });
    throw new ReduceScopeRefusedError(
      `The plan was not reduced: ${why}. Plan v${version} and the task stay as they were.`,
    );
  }

  // Artifacts before the run state: the old spec, the new spec, the renderings, the approval.
  const next = SpecSchema.parse(applied.spec);
  const planVersion = version + 1;
  if ((await runLog.readJson(ctx.ref, paths.specVersion(version))) === undefined) {
    await runLog.writeJson(ctx.ref, paths.specVersion(version), spec, "internal");
  }
  await runLog.writeJson(ctx.ref, paths.spec, next, "internal");
  await runLog.writeText(ctx.ref, paths.specMd, renderSpecMarkdown(next), "internal");
  const toReview = next.increments.length <= builtCount;
  const currentDropped =
    !toReview &&
    next.increments[state.incrementIndex]?.id !== spec.increments[state.incrementIndex]?.id;
  const base: RunState = { ...state, planVersion };
  const nextState: RunState = toReview
    ? {
        ...without(base, "lastCiFailure"),
        blockedFrom: state.blockedFrom === "previewing" ? "previewing" : "reviewing",
        incrementIndex: Math.max(0, builtCount - 1),
        reviewRound: 1,
        attempt: 1,
      }
    : currentDropped
      ? { ...without(base, "lastCiFailure"), attempt: 1 }
      : base;
  const analysis = await requireAnalysis(ctx, state.round);
  await writePlanRenderings(ctx, nextState, analysis, next, planVersion);
  const md = (await runLog.readText(ctx.ref, paths.planInternal)) ?? "";
  const comments = `Scope reduced by the Operator from plan v${version}: ${text}`;
  const doc = PlanApprovalSchema.parse({
    schemaVersion: 1,
    audience: "internal",
    taskId: id,
    planVersion,
    planSha256: createHash("sha256").update(md).digest("hex"),
    required: true,
    reasons: approval.reasons,
    decision: "approved",
    comments,
    decidedBy: input.by,
    role: "operator",
    decidedAt: ctx.d.now().toISOString(),
  });
  await runLog.writeJson(ctx.ref, paths.approval, doc, "internal");
  await runLog.appendLine(ctx.ref, paths.approvals, JSON.stringify(doc));
  await writeRecord({
    planVersion: version,
    newPlanVersion: planVersion,
    status: "applied",
    text,
    by: input.by,
    builtCount,
    dropped: applied.dropped,
    shrunk: applied.shrunk,
    droppedCriteria: applied.droppedCriteria,
    reason: result.output.reason,
  });
  // The reviewers and the approver see the reduction as an Operator decision (design item 3).
  await recordInstruction(ctx, {
    text: `Scope reduced (plan v${version} to v${planVersion}): ${text}`,
    by: input.by,
    ...(state.blockedFrom !== undefined ? { from: state.blockedFrom } : {}),
  });
  await writeRunState(runLog, ctx.ref, nextState);
  const list = (items: { id: string }[]) => items.map((i) => i.id).join(", ") || "none";
  await event(ctx, {
    type: "notice",
    step: "plan",
    note: `Scope reduced by ${input.by}: plan v${version} to v${planVersion} ("${text}"). Dropped: ${list(applied.dropped)}; shrunk: ${list(applied.shrunk)}; built and kept: ${builtCount}. No new plan approval: it only reduces the approved plan`,
    data: {
      reduceScope: "applied",
      text,
      by: input.by,
      fromVersion: version,
      planVersion,
      dropped: applied.dropped.map((d) => d.id),
      shrunk: applied.shrunk.map((s) => s.id),
      droppedCriteria: applied.droppedCriteria,
    },
  });
  return {
    fromVersion: version,
    planVersion,
    built: spec.increments.slice(0, builtCount).map((i) => ({ id: i.id, title: i.title })),
    dropped: applied.dropped,
    shrunk: applied.shrunk,
    droppedCriteria: applied.droppedCriteria,
    toReview,
  };
}
