import {
  AnalysisSchema,
  isDecisionPath,
  LIGHT_LAST_QUESTION_ROUND,
  type LightRecord,
  LightRecordSchema,
  lightPathEligibility,
  lightPlanReasons,
  type RunState,
  type SupervisorLightOutput,
  type Workspace,
} from "@apptoria/core";
import { lightCall, validateLight } from "@apptoria/machines";
import {
  block,
  brainRoots,
  budgetLimitNote,
  type Ctx,
  event,
  finishStep,
  gate,
  leakOptions,
  runStep,
} from "../context.js";
import { taskBrainView } from "../learning/brain-view.js";
import { productHasCode, projectMapFor } from "../project-map.js";
import { requireRunState, writeRunState } from "../run-state.js";
import { specFromPlan, supervisorTools, writeQuestionnaire } from "./analyzing.js";
import { loadHistory, outputOf } from "./load.js";
import { paths } from "./paths.js";

/** Run-log folder and record of the light path (milestone 8 item 18). */
export const lightFolder = "01-spec/light";
export const lightRecordPath = `${lightFolder}/light.json`;

export async function readLightRecord(ctx: Ctx): Promise<LightRecord | undefined> {
  const parsed = LightRecordSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, lightRecordPath));
  return parsed.success ? parsed.data : undefined;
}

type LightOutput = SupervisorLightOutput;

/**
 * The light analysis and plan of a small task (milestone 8 item 18), before analysis round 1.
 * Returns `full` when the full path runs (the task is not eligible, or the light answer fell back
 * or failed), `park` when the task was blocked or deferred, and `done` when the light answer
 * stood or asked questions. When it stood, round 1's analysis, the spec, and the plan step's meta
 * are written exactly as the full path writes them; when it asked, round 1's analysis and
 * questionnaire are written from it (the light analysis is reused, not thrown away). Either way
 * the run state is at round 1 `open`, so the analyzing handler goes on from there. Re-entrant
 * through `01-spec/light/light.json`.
 */
export async function lightStep(
  ctx: Ctx,
  ws: Workspace,
  state: RunState,
): Promise<"full" | "park" | "done"> {
  const { runLog } = ctx.d;
  const previous = await readLightRecord(ctx);
  if (previous) {
    if (previous.status === "fallback" || previous.status === "failed") return "full";
    await writeRunState(runLog, ctx.ref, {
      ...state,
      round: previous.round ?? 1,
      roundStatus: "open",
    });
    return "done";
  }
  const eligible = lightPathEligibility(ctx.task, {
    enabled: ctx.d.config.supervisor?.lightPath !== false,
    hasCode: await productHasCode(ctx, ws),
  });
  if (!eligible.eligible) return "full";
  const run = await runLight(ctx, ws, { round: 1, folder: lightFolder });
  if (run.kind === "park") return "park";
  if (run.kind === "failed") {
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Light analysis and plan not used; the full path runs: ${run.why}`,
      data: { light: "failed" },
    });
    return "full";
  }
  const { output, record } = run;
  if (output.analysis.questions.length > 0) {
    await askFromLight(ctx, { round: 1, output, record, finish: run.finish });
    return "done";
  }
  if (output.analysis.nothingToChange !== undefined) {
    await nothingFromLight(ctx, { round: 1, output, record, finish: run.finish });
    return "done";
  }
  const reasons = lightPlanReasons(output);
  if (reasons.length > 0) {
    await run.finish(lightFolder);
    await record("fallback", reasons);
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Light analysis and plan not used; the full path runs: ${reasons.join("; ")}`,
      data: { light: "fallback", reasons },
    });
    return "full";
  }
  await applyLight(ctx, { round: 1, state, output, record, finish: run.finish });
  return "done";
}

/**
 * After the requester answered the questions of a light answer (round N): one more light call
 * with the light analysis and the answers, for round N+1. It stands as the plan when it fits the
 * light limits; with new questions (up to round 2) they are asked from it again; when the plan is
 * over the limits, its analysis becomes round N+1 and the full plan step runs from it, so nothing
 * is analyzed again. Only a failed call, or questions in round 3, leave the full analysis to run,
 * and it reads the light rounds as earlier rounds. Returns `full` when the caller starts the full
 * analysis round, `park`, or `done` with the run state at round N+1 `open`. Re-entrant through
 * the light record.
 */
export async function lightFollowUp(
  ctx: Ctx,
  ws: Workspace,
  state: RunState,
): Promise<"full" | "park" | "done"> {
  const { runLog } = ctx.d;
  const previous = await readLightRecord(ctx);
  if (!previous) return "full";
  const round = state.round + 1;
  const open = async (): Promise<"done"> => {
    await writeRunState(runLog, ctx.ref, {
      ...(await requireRunState(runLog, ctx.ref)),
      round,
      roundStatus: "open",
    });
    return "done";
  };
  if ((previous.round ?? 1) === round) {
    // A crash after the record: go on from what was written.
    return (await runLog.readJson(ctx.ref, paths.analysis(round))) !== undefined ? open() : "full";
  }
  if (previous.status !== "questions" || (previous.round ?? 1) !== state.round) return "full";

  const folder = `${lightFolder}/round-${round}`;
  const run = await runLight(ctx, ws, { round, folder });
  if (run.kind === "park") return "park";
  if (run.kind === "failed") {
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Light analysis reused as context: the light call after the answers failed (${run.why}); the full analysis runs with the light analysis and the answers`,
      data: { light: "failed", reused: true, round },
    });
    return "full";
  }
  const { output, record } = run;
  if (output.analysis.questions.length > 0) {
    if (round > LIGHT_LAST_QUESTION_ROUND) {
      await run.finish(folder);
      const why = `questions in round ${round}`;
      await record("fallback", [why]);
      await event(ctx, {
        type: "notice",
        step: "plan",
        note: `Light analysis reused as context: ${why}; the full analysis runs with the light analysis and the answers`,
        data: { light: "fallback", reused: true, round },
      });
      return "full";
    }
    await askFromLight(ctx, { round, output, record, finish: run.finish, folder });
    return "done";
  }
  if (output.analysis.nothingToChange !== undefined) {
    await nothingFromLight(ctx, { round, output, record, finish: run.finish, folder });
    return "done";
  }
  const reasons = lightPlanReasons(output);
  if (reasons.length > 0) {
    // The analysis stands; only the plan needs the full plan step.
    await writeLightAnalysis(ctx, round, output);
    await run.finish(folder);
    await record("fallback", reasons);
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Light analysis reused after the answers; the full plan step runs from it: ${reasons.join("; ")}`,
      data: { light: "fallback", reused: true, round, reasons },
    });
    return open();
  }
  await applyLight(ctx, {
    round,
    state: await requireRunState(runLog, ctx.ref),
    output,
    record,
    finish: run.finish,
    reused: true,
  });
  return "done";
}

type RecordFn = (status: LightRecord["status"], reasons: string[]) => Promise<void>;
type FinishFn = (folder: string) => Promise<void>;

type LightRun =
  | { kind: "park" }
  | { kind: "failed"; why: string }
  | { kind: "ok"; output: LightOutput; record: RecordFn; finish: FinishFn };

/** One light call for `round`, with the earlier rounds and their answers. */
async function runLight(
  ctx: Ctx,
  ws: Workspace,
  input: { round: number; folder: string },
): Promise<LightRun> {
  const { runLog } = ctx.d;
  const { round, folder } = input;
  const allowed = await gate(ctx, "analyzing", { step: "light" });
  if (!allowed.ok) return { kind: "park" };
  const roots = brainRoots(ctx, ws);
  const settledDecisions = (await ctx.d.brain.entries(roots)).filter(
    (e) => e.layer === "project" && isDecisionPath(e.path),
  );
  const projectMap = await projectMapFor(ctx, ws);
  const history = round > 1 ? await loadHistory(ctx, round) : [];
  const record: RecordFn = async (status, reasons) => {
    const doc = LightRecordSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      status,
      reasons,
      round,
      projectMap: projectMap !== undefined,
      createdAt: ctx.d.now().toISOString(),
    });
    await runLog.writeJson(ctx.ref, lightRecordPath, doc, "internal");
  };
  let warnings: string[] = [];
  const call = lightCall({
    task: ctx.task,
    round,
    history,
    ...(projectMap !== undefined ? { projectMap } : {}),
    brain: await taskBrainView(ctx, ws, "supervisor"),
    cwd: ws.path,
    factoryBrainDir: ctx.d.factoryBrainDir,
    ...supervisorTools(ctx, ws),
    validate: async (output) => {
      const checked = await validateLight(output, {
        round,
        history,
        brainExists: (layer, path) => ctx.d.brain.exists(roots, layer, path),
        leakOptions: leakOptions(ctx),
        taskDescription: ctx.task.description,
        settledDecisions,
      });
      warnings = checked.warnings;
      return checked.errors;
    },
  });
  const { result } = await runStep(ctx, call, { folder, remainingUsd: allowed.remainingUsd });
  if (!result.ok) {
    await finishStep(ctx, folder, call, result);
    if (result.reason === "budget_exceeded") {
      await block(ctx, "analyzing", await budgetLimitNote(ctx, "analyzing", "light"));
      return { kind: "park" };
    }
    const why =
      result.reason === "validation"
        ? `the answer did not pass the checks (${result.errors.slice(0, 3).join("; ")})`
        : `the call ended with ${result.reason}`;
    await record("failed", [why]);
    return { kind: "failed", why };
  }
  for (const warning of warnings)
    await event(ctx, { type: "notice", step: "analyze", note: warning });
  return {
    kind: "ok",
    output: result.output,
    record,
    finish: (at) => finishStep(ctx, at, call, result),
  };
}

/** The round input and the analysis of a light answer, written as the full path writes them. */
async function writeLightAnalysis(ctx: Ctx, round: number, output: LightOutput) {
  const { runLog } = ctx.d;
  await runLog.writeJson(
    ctx.ref,
    paths.roundInput(round),
    {
      schemaVersion: 1,
      taskId: ctx.task.id,
      round,
      task: ctx.task,
      history: round > 1 ? await loadHistory(ctx, round) : [],
      path: "light",
    },
    "internal",
  );
  const analysis = AnalysisSchema.parse({
    ...output.analysis,
    schemaVersion: 1,
    audience: "internal",
    taskId: ctx.task.id,
    tenantId: ctx.task.tenantId,
    projectId: ctx.task.projectId,
    round,
    language: ctx.task.language,
    createdAt: ctx.d.now().toISOString(),
  });
  // Artifacts before metas (the resume ordering rule): the questionnaire, then the analysis.
  await writeQuestionnaire(ctx, round, outputOf(analysis));
  await runLog.writeJson(ctx.ref, paths.analysis(round), analysis, "internal");
  return analysis;
}

/**
 * The questions of a light answer go to the requester from it: its analysis is round `round`
 * with its questionnaire, and the run state is at that round `open`, so the analyzing handler
 * moves to `awaiting_answers`. No full analysis runs.
 */
async function askFromLight(
  ctx: Ctx,
  input: {
    round: number;
    output: LightOutput;
    record: RecordFn;
    finish: FinishFn;
    folder?: string;
  },
): Promise<void> {
  const { round, output } = input;
  await writeLightAnalysis(ctx, round, output);
  await input.finish(input.folder ?? lightFolder);
  // Reasons other than questions are kept: they still hold after the answers.
  await input.record("questions", lightPlanReasons(output));
  const n = output.analysis.questions.length;
  await event(ctx, {
    type: "notice",
    step: "plan",
    note: `Light analysis reused: ${n} question${n === 1 ? "" : "s"} for the requester asked from it; the full analysis does not run`,
    data: { light: "questions", reused: true, round, questions: n },
  });
  await writeRunState(ctx.d.runLog, ctx.ref, {
    ...(await requireRunState(ctx.d.runLog, ctx.ref)),
    round,
    roundStatus: "open",
  });
}

/**
 * A light answer that says there is nothing to change: its analysis is round `round` and the run
 * state is at that round `open`, so the analyzing handler closes the task without a plan.
 */
async function nothingFromLight(
  ctx: Ctx,
  input: {
    round: number;
    output: LightOutput;
    record: RecordFn;
    finish: FinishFn;
    folder?: string;
  },
): Promise<void> {
  const { round, output } = input;
  await writeLightAnalysis(ctx, round, output);
  await input.finish(input.folder ?? lightFolder);
  await input.record("nothing_to_change", []);
  await writeRunState(ctx.d.runLog, ctx.ref, {
    ...(await requireRunState(ctx.d.runLog, ctx.ref)),
    round,
    roundStatus: "open",
  });
}

/**
 * A light answer that stands: the analysis of `round`, the spec, and the plan step's meta (where
 * the plan step looks for it, so the analyzing handler treats the plan as made), then the run
 * state at `round` `open`.
 */
async function applyLight(
  ctx: Ctx,
  input: {
    round: number;
    state: RunState;
    output: LightOutput;
    record: RecordFn;
    finish: FinishFn;
    reused?: boolean;
  },
): Promise<void> {
  const { runLog } = ctx.d;
  const { round, state, output } = input;
  const analysis = await writeLightAnalysis(ctx, round, output);
  await runLog.writeJson(
    ctx.ref,
    paths.specInput,
    {
      schemaVersion: 1,
      taskId: ctx.task.id,
      round,
      planVersion: state.planVersion + 1,
      analysis: paths.analysis(round),
      path: "light",
    },
    "internal",
  );
  await specFromPlan(ctx, output.plan, analysis);
  await input.finish(paths.specFolder);
  await input.record("applied", []);
  await event(ctx, {
    type: "notice",
    step: "plan",
    note: input.reused
      ? "Light analysis reused: the answers went back to one light call, which made the plan"
      : "Light analysis and plan: one supervisor call for this small task",
    data: { light: "applied", ...(input.reused ? { reused: true, round } : {}) },
  });
  await writeRunState(runLog, ctx.ref, {
    ...(await requireRunState(runLog, ctx.ref)),
    round,
    roundStatus: "open",
  });
}
