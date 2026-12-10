import {
  AnalysisSchema,
  isDecisionPath,
  type LightRecord,
  LightRecordSchema,
  lightFallbackReasons,
  lightPathEligibility,
  type RunState,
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
import { specFromPlan, supervisorTools } from "./analyzing.js";
import { paths } from "./paths.js";

/** Run-log folder and record of the light path (milestone 8 item 18). */
export const lightFolder = "01-spec/light";
export const lightRecordPath = `${lightFolder}/light.json`;

export async function readLightRecord(ctx: Ctx): Promise<LightRecord | undefined> {
  const parsed = LightRecordSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, lightRecordPath));
  return parsed.success ? parsed.data : undefined;
}

/**
 * The light analysis and plan of a small task (milestone 8 item 18), before analysis round 1.
 * Returns `full` when the full path runs (the task is not eligible, or the light answer fell back
 * or failed), `park` when the task was blocked or deferred, and `done` when the light answer
 * stood: round 1's analysis, the spec, and the plan step's meta are written exactly as the full
 * path writes them, and the run state is at round 1 `open`, so the analyzing handler goes on to
 * the plan renderings as if both steps had run. Re-entrant through `01-spec/light/light.json`.
 */
export async function lightStep(
  ctx: Ctx,
  ws: Workspace,
  state: RunState,
): Promise<"full" | "park" | "done"> {
  const { runLog } = ctx.d;
  const previous = await readLightRecord(ctx);
  if (previous) {
    if (previous.status !== "applied") return "full";
    await writeRunState(runLog, ctx.ref, { ...state, round: 1, roundStatus: "open" });
    return "done";
  }
  const eligible = lightPathEligibility(ctx.task, {
    enabled: ctx.d.config.supervisor?.lightPath !== false,
    hasCode: await productHasCode(ctx, ws),
  });
  if (!eligible.eligible) return "full";

  const allowed = await gate(ctx, "analyzing", { step: "light" });
  if (!allowed.ok) return "park";
  const roots = brainRoots(ctx, ws);
  const settledDecisions = (await ctx.d.brain.entries(roots)).filter(
    (e) => e.layer === "project" && isDecisionPath(e.path),
  );
  const projectMap = await projectMapFor(ctx, ws);
  const record = async (status: LightRecord["status"], reasons: string[]) => {
    const doc = LightRecordSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      status,
      reasons,
      projectMap: projectMap !== undefined,
      createdAt: ctx.d.now().toISOString(),
    });
    await runLog.writeJson(ctx.ref, lightRecordPath, doc, "internal");
  };
  let warnings: string[] = [];
  const call = lightCall({
    task: ctx.task,
    ...(projectMap !== undefined ? { projectMap } : {}),
    brain: await taskBrainView(ctx, ws, "supervisor"),
    cwd: ws.path,
    factoryBrainDir: ctx.d.factoryBrainDir,
    ...supervisorTools(ctx, ws),
    validate: async (output) => {
      const checked = await validateLight(output, {
        round: 1,
        history: [],
        brainExists: (layer, path) => ctx.d.brain.exists(roots, layer, path),
        leakOptions: leakOptions(ctx),
        taskDescription: ctx.task.description,
        settledDecisions,
      });
      warnings = checked.warnings;
      return checked.errors;
    },
  });
  const { result } = await runStep(ctx, call, {
    folder: lightFolder,
    remainingUsd: allowed.remainingUsd,
  });
  if (!result.ok) {
    await finishStep(ctx, lightFolder, call, result);
    if (result.reason === "budget_exceeded") {
      await block(ctx, "analyzing", await budgetLimitNote(ctx, "analyzing", "light"));
      return "park";
    }
    const why =
      result.reason === "validation"
        ? `the answer did not pass the checks (${result.errors.slice(0, 3).join("; ")})`
        : `the call ended with ${result.reason}`;
    await record("failed", [why]);
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Light analysis and plan not used; the full path runs: ${why}`,
      data: { light: "failed" },
    });
    return "full";
  }
  const reasons = lightFallbackReasons(result.output);
  if (reasons.length > 0) {
    await finishStep(ctx, lightFolder, call, result);
    await record("fallback", reasons);
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Light analysis and plan not used; the full path runs: ${reasons.join("; ")}`,
      data: { light: "fallback", reasons },
    });
    return "full";
  }
  for (const warning of warnings)
    await event(ctx, { type: "notice", step: "analyze", note: warning });

  // The same files as the full path, artifacts before metas (the resume ordering rule).
  const now = ctx.d.now().toISOString();
  await runLog.writeJson(
    ctx.ref,
    paths.roundInput(1),
    { schemaVersion: 1, taskId: ctx.task.id, round: 1, task: ctx.task, history: [], path: "light" },
    "internal",
  );
  const analysis = AnalysisSchema.parse({
    ...result.output.analysis,
    schemaVersion: 1,
    audience: "internal",
    taskId: ctx.task.id,
    tenantId: ctx.task.tenantId,
    projectId: ctx.task.projectId,
    round: 1,
    language: ctx.task.language,
    createdAt: now,
  });
  await runLog.writeJson(ctx.ref, paths.analysis(1), analysis, "internal");
  await runLog.writeJson(
    ctx.ref,
    paths.specInput,
    {
      schemaVersion: 1,
      taskId: ctx.task.id,
      round: 1,
      planVersion: state.planVersion + 1,
      analysis: paths.analysis(1),
      path: "light",
    },
    "internal",
  );
  await specFromPlan(ctx, result.output.plan, analysis);
  // The meta goes where the plan step looks for it, so the analyzing handler treats the plan as
  // made: round 1, step plan, success.
  await finishStep(ctx, paths.specFolder, call, result);
  await record("applied", []);
  await event(ctx, {
    type: "notice",
    step: "plan",
    note: "Light analysis and plan: one supervisor call for this small task",
    data: { light: "applied" },
  });
  await writeRunState(runLog, ctx.ref, {
    ...(await requireRunState(runLog, ctx.ref)),
    round: 1,
    roundStatus: "open",
  });
  return "done";
}
