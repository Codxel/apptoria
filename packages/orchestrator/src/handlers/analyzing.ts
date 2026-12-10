import {
  type Analysis,
  AnalysisSchema,
  AnswersSchema,
  InternalQuestionnaireSchema,
  isDecisionPath,
  noWorkAnswer,
  type RunState,
  type Spec,
  SpecSchema,
  StepMetaSchema,
  type SupervisorAnalyzeOutput,
  type SupervisorPlanOutput,
  supportedSensitiveAreas,
  type Workspace,
} from "@apptoria/core";
import { guardFor, supervisorPolicy } from "@apptoria/hooks";
import { analyzeCall, planCall, validateAnalysis, validatePlan } from "@apptoria/machines";
import { computeCost } from "../budget.js";
import {
  block,
  brainRoots,
  brainTools,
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
import { recordStepFailure } from "../failure-note.js";
import { taskBrainView } from "../learning/brain-view.js";
import { frozenIncrements, planReasons } from "../preview/feedback.js";
import { projectMapFor } from "../project-map.js";
import { writeClientArtifact } from "../publish.js";
import { renderPlanClient } from "../render/plan-client.js";
import { renderPlanInternal } from "../render/plan-internal.js";
import { toClientQuestionnaire } from "../render/questionnaire.js";
import { renderSpecMarkdown } from "../render/spec-md.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { interpretAnswers } from "./interpret-answers.js";
import { lightFollowUp, lightStep } from "./light.js";
import { loadHistory, outputOf, requireAnalysis } from "./load.js";
import { closeNothingToChange } from "./nothing.js";
import { paths } from "./paths.js";
import type { Outcome } from "./types.js";

/** queued -> analyzing, then the task worktree (created here so the Supervisor reads it). */
export async function handleQueued(ctx: Ctx): Promise<Outcome> {
  await moveTask(ctx, "queued", "analyzing");
  await ensureWorkspace(ctx);
  return "continue";
}

export function supervisorTools(ctx: Ctx, ws: Workspace) {
  const brain = brainTools(ctx, ws);
  const policy = supervisorPolicy({
    readRoots: [ws.path, ctx.d.factoryBrainDir],
    mcpTools: brain.mcpTools,
  });
  return {
    guard: guardFor(policy),
    tools: [...policy.tools],
    ...(brain.toolServers.length > 0 ? { toolServers: brain.toolServers } : {}),
  };
}

/** analyzing (design 5.2): analysis rounds, then plan mode when a round has no questions. */
export async function handleAnalyzing(ctx: Ctx): Promise<Outcome> {
  const { ws } = await ensureWorkspace(ctx);
  const { runLog } = ctx.d;
  let state = await requireRunState(runLog, ctx.ref);

  // Milestone 8 item 18: a small task first tries the light analysis and plan.
  if (state.round === 0 && state.roundStatus === "none" && state.pendingFeedback === undefined) {
    const light = await lightStep(ctx, ws, state);
    if (light === "park") return "park";
    state = await requireRunState(runLog, ctx.ref);
  }

  const startRound =
    state.roundStatus !== "open" &&
    (state.roundStatus === "none" ||
      state.roundStatus === "answered" ||
      state.pendingFeedback !== undefined);
  if (startRound) {
    if (state.roundStatus === "answered" && !(await interpretAnswers(ctx, ws, state.round))) {
      return "park";
    }
    // An answer that chose only an option meaning "nothing to build" closes the task now. Never
    // once increments are built (preview feedback): that work waits for its review and merge.
    if (state.roundStatus === "answered" && !state.feedbackResume) {
      const noWork = await noWorkFromAnswers(ctx, state.round);
      if (noWork !== undefined) {
        return closeNothingToChange(ctx, "analyzing", { reason: noWork, source: "answer" });
      }
    }
    // The answers to questions of a light answer go back to a light call, with its analysis.
    if (state.roundStatus === "answered" && state.pendingFeedback === undefined) {
      const light = await lightFollowUp(ctx, ws, state);
      if (light === "park") return "park";
      state = await requireRunState(runLog, ctx.ref);
    }
  }
  if (startRound && state.roundStatus !== "open") {
    const round = state.round + 1;
    const history = await loadHistory(ctx, round);
    const snapshot = await taskBrainView(ctx, ws, "supervisor");
    await runLog.writeJson(
      ctx.ref,
      paths.roundInput(round),
      {
        schemaVersion: 1,
        taskId: ctx.task.id,
        round,
        task: ctx.task,
        history,
        ...(state.pendingFeedback !== undefined ? { pendingFeedback: state.pendingFeedback } : {}),
        brainIndex: {
          core: snapshot.core.map((d) => `${d.layer}: ${d.path}`),
          decisions: snapshot.decisions.map((d) => `${d.layer}: ${d.path}`),
          others: snapshot.others.map((d) => `${d.layer}: ${d.path}`),
        },
      },
      "internal",
    );
    state = { ...state, round, roundStatus: "open" };
    await writeRunState(runLog, ctx.ref, state);
  }

  if (state.roundStatus === "open") {
    const done = await runLog.readJson(ctx.ref, paths.analysis(state.round));
    if (done === undefined || !AnalysisSchema.safeParse(done).success) {
      const ok = await analyzeRound(ctx, ws, state);
      if (!ok) return "park";
    }
    // Read again: the step may have cleared lastFailure.
    state = {
      ...without(await requireRunState(runLog, ctx.ref), "pendingFeedback"),
      roundStatus: "analyzed",
    };
    await writeRunState(runLog, ctx.ref, state);
  }

  if (state.roundStatus === "analyzed") {
    const analysis = await requireAnalysis(ctx, state.round);
    if (analysis.questions.length > 0) {
      const n = analysis.questions.length;
      await moveTask(
        ctx,
        "analyzing",
        "awaiting_answers",
        `${n} question${n === 1 ? "" : "s"}, round ${state.round}`,
      );
      return "continue";
    }
    // The Supervisor found nothing to build: no plan, no build, no review (never once
    // increments are built; the plan step keeps them).
    if (analysis.nothingToChange !== undefined && !state.feedbackResume) {
      return closeNothingToChange(ctx, "analyzing", {
        reason: analysis.nothingToChange,
        source: "analysis",
      });
    }
    const planned = await planStep(ctx, ws, state);
    if (!planned) return "park";
    state = planned;
  }

  if (state.roundStatus === "planned") {
    await moveTask(ctx, "analyzing", "plan_ready", `plan v${state.planVersion}`);
    return "continue";
  }
  throw new Error(`${ctx.task.id}: unexpected round status ${state.roundStatus} in analyzing`);
}

/**
 * The reason to close when the answers of `round` chose only options their questions mark as
 * meaning nothing is to be built, or undefined.
 */
async function noWorkFromAnswers(ctx: Ctx, round: number): Promise<string | undefined> {
  const answers = AnswersSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.answers(round)),
  );
  const questionnaire = InternalQuestionnaireSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.questionnaireInternal(round)),
  );
  if (!answers.success || !questionnaire.success) return undefined;
  const hit = noWorkAnswer(questionnaire.data.questions, answers.data.answers);
  if (!hit) return undefined;
  const chose = hit.options.map((o) => `"${o}"`).join(", ");
  return `the answer to ${hit.questionId} (${hit.question}) chose ${chose}`;
}

/** Runs Supervisor analyze for the open round. Returns false when the task was blocked. */
async function analyzeRound(ctx: Ctx, ws: Workspace, state: RunState): Promise<boolean> {
  const allowed = await gate(ctx, "analyzing", { step: "analysis" });
  if (!allowed.ok) return false;
  const round = state.round;
  const folder = paths.round(round);
  const roots = brainRoots(ctx, ws);
  const history = await loadHistory(ctx, round);
  const snapshot = await taskBrainView(ctx, ws, "supervisor");
  const settledDecisions = (await ctx.d.brain.entries(roots)).filter(
    (e) => e.layer === "project" && isDecisionPath(e.path),
  );
  let warnings: string[] = [];
  const projectMap = await projectMapFor(ctx, ws);
  const call = analyzeCall({
    task: ctx.task,
    round,
    history,
    ...(projectMap !== undefined ? { projectMap } : {}),
    ...(state.pendingFeedback !== undefined ? { pendingFeedback: state.pendingFeedback } : {}),
    brain: snapshot,
    cwd: ws.path,
    factoryBrainDir: ctx.d.factoryBrainDir,
    ...supervisorTools(ctx, ws),
    validate: async (output) => {
      const checked = await validateAnalysis(output, {
        round,
        history,
        brainExists: (layer, path) => ctx.d.brain.exists(roots, layer, path),
        leakOptions: leakOptions(ctx),
        taskDescription: ctx.task.description,
        ...(state.pendingFeedback !== undefined ? { feedback: state.pendingFeedback } : {}),
        settledDecisions,
      });
      warnings = checked.warnings;
      return checked.errors;
    },
  });
  const { result, denials } = await runStep(ctx, call, {
    folder,
    remainingUsd: allowed.remainingUsd,
  });
  if (!result.ok) {
    await finishStep(ctx, folder, call, result);
    const note =
      result.reason === "budget_exceeded"
        ? await budgetLimitNote(ctx, "analyzing", "analysis")
        : await recordStepFailure(ctx, `Analysis round ${round} failed`, call, result, denials);
    await block(ctx, "analyzing", note);
    return false;
  }
  for (const warning of warnings)
    await event(ctx, { type: "notice", step: "analyze", note: warning });

  const output = result.output;
  const analysis = AnalysisSchema.parse({
    ...output,
    schemaVersion: 1,
    audience: "internal",
    taskId: ctx.task.id,
    tenantId: ctx.task.tenantId,
    projectId: ctx.task.projectId,
    round,
    language: ctx.task.language,
    createdAt: ctx.d.now().toISOString(),
  });
  await writeQuestionnaire(ctx, round, output);
  await ctx.d.runLog.writeJson(ctx.ref, paths.analysis(round), analysis, "internal");
  await finishStep(ctx, folder, call, result);
  return true;
}

/**
 * The questionnaire files of a round with questions (the client file first: on a leak nothing of
 * the round is written). Nothing when the analysis has no questions. The full analysis and the
 * light path both write them.
 */
export async function writeQuestionnaire(
  ctx: Ctx,
  round: number,
  output: SupervisorAnalyzeOutput,
): Promise<void> {
  if (output.questions.length === 0) return;
  const internal = InternalQuestionnaireSchema.parse({
    schemaVersion: 1,
    audience: "internal",
    taskId: ctx.task.id,
    round,
    language: ctx.task.language,
    questions: output.questions,
    proposeClosing: output.proposeClosing,
    ...(output.closingNote !== undefined ? { closingNote: output.closingNote } : {}),
  });
  const client = toClientQuestionnaire(internal);
  await writeClientArtifact(ctx.d, ctx.task, paths.questionnaire(round), client);
  await ctx.d.runLog.writeJson(ctx.ref, paths.questionnaireInternal(round), internal, "internal");
}

/**
 * Writes `spec.json` and `output.md` from a plan answer (the plan step and the light path of
 * milestone 8 item 18). Milestone 8 item 8: only the sensitive areas a touching point or a file
 * supports are kept.
 */
export async function specFromPlan(
  ctx: Ctx,
  output: SupervisorPlanOutput,
  analysis: Pick<Analysis, "points">,
): Promise<Spec> {
  const areas = supportedSensitiveAreas({
    sensitiveAreas: output.sensitiveAreas,
    affectedFiles: output.affectedFiles,
    points: analysis.points,
  });
  const spec = SpecSchema.parse({
    ...output,
    schemaVersion: 1,
    taskId: ctx.task.id,
    language: output.language ?? ctx.task.language,
    sensitiveAreas: areas.kept,
    ...(areas.dropped.length > 0 ? { droppedSensitiveAreas: areas.dropped } : {}),
  });
  if (areas.dropped.length > 0) {
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Plan: ${areas.dropped.map((d) => d.note).join(" ")}`,
      data: { dropped: areas.dropped.map((d) => d.area) },
    });
  }
  await ctx.d.runLog.writeJson(ctx.ref, paths.spec, spec, "internal");
  await ctx.d.runLog.writeText(ctx.ref, paths.specMd, renderSpecMarkdown(spec), "internal");
  return spec;
}

/**
 * The plan renderings (`plan.md` for the requester, `plan.internal.md` with the approval reasons
 * and the cost) of a plan version. The plan step and the bounded adjust (milestone 8 item 20)
 * both write them.
 */
export async function writePlanRenderings(
  ctx: Ctx,
  state: RunState,
  analysis: Analysis,
  spec: Spec,
  planVersion: number,
): Promise<void> {
  const reasons = await planReasons(ctx, state, analysis, spec);
  const cost = await computeCost(ctx.d.runLog, ctx.ref, ctx.task);
  await writeClientArtifact(
    ctx.d,
    ctx.task,
    paths.planClient,
    renderPlanClient({ task: ctx.task, analysis, spec, language: ctx.task.language }),
  );
  await ctx.d.runLog.writeText(
    ctx.ref,
    paths.planInternal,
    renderPlanInternal({ task: ctx.task, analysis, spec, planVersion, reasons, cost }),
    "internal",
  );
}

/**
 * Supervisor plan mode for a round without questions, then the plan renderings. Returns the new
 * run state, or undefined when the task was blocked.
 */
async function planStep(ctx: Ctx, ws: Workspace, state: RunState): Promise<RunState | undefined> {
  const { runLog } = ctx.d;
  const round = state.round;
  const analysis = await requireAnalysis(ctx, round);
  const planVersion = state.planVersion + 1;

  const meta = StepMetaSchema.safeParse(await runLog.readJson(ctx.ref, paths.specMeta));
  const alreadyPlanned =
    meta.success &&
    meta.data.round === round &&
    meta.data.result === "success" &&
    (await runLog.readJson(ctx.ref, paths.spec)) !== undefined;

  if (!alreadyPlanned) {
    const allowed = await gate(ctx, "analyzing", { step: "plan" });
    if (!allowed.ok) return undefined;
    const roots = brainRoots(ctx, ws);
    const history = await loadHistory(ctx, round);
    const projectMap = await projectMapFor(ctx, ws);
    // Milestone 6 design 9.3: a plan updated by preview feedback keeps the built increments.
    const frozen = await frozenIncrements(ctx, state);
    await runLog.writeJson(
      ctx.ref,
      paths.specInput,
      {
        schemaVersion: 1,
        taskId: ctx.task.id,
        round,
        planVersion,
        analysis: paths.analysis(round),
        ...(frozen ? { builtIncrements: frozen.increments.map((i) => i.id) } : {}),
        // Milestone 8 item 18: which path made the plan.
        path: "full",
      },
      "internal",
    );
    const call = {
      ...planCall({
        task: ctx.task,
        analysis: outputOf(analysis),
        history: history.filter((r) => r.round < round),
        brain: await taskBrainView(ctx, ws, "supervisor"),
        cwd: ws.path,
        factoryBrainDir: ctx.d.factoryBrainDir,
        ...supervisorTools(ctx, ws),
        ...(frozen ? { built: frozen } : {}),
        ...(projectMap !== undefined ? { projectMap } : {}),
        validate: (output) =>
          validatePlan(output, {
            brainExists: (layer, path) => ctx.d.brain.exists(roots, layer, path),
            leakOptions: leakOptions(ctx),
            ...(frozen ? { frozen } : {}),
          }),
      }),
      round,
    };
    const { result, denials } = await runStep(ctx, call, {
      folder: paths.specFolder,
      remainingUsd: allowed.remainingUsd,
    });
    if (!result.ok) {
      await finishStep(ctx, paths.specFolder, call, result);
      const note =
        result.reason === "budget_exceeded"
          ? await budgetLimitNote(ctx, "analyzing", "plan")
          : await recordStepFailure(ctx, "Planning failed", call, result, denials);
      await block(ctx, "analyzing", note);
      return undefined;
    }
    await specFromPlan(ctx, result.output, analysis);
    await finishStep(ctx, paths.specFolder, call, result);
  }

  const spec = SpecSchema.parse(await runLog.readJson(ctx.ref, paths.spec));
  await writePlanRenderings(ctx, state, analysis, spec, planVersion);
  // Read again: the step may have cleared lastFailure.
  const next: RunState = {
    ...(await requireRunState(runLog, ctx.ref)),
    planVersion,
    roundStatus: "planned",
  };
  await writeRunState(runLog, ctx.ref, next);
  return next;
}
