import {
  applyRefresh,
  MAX_REFRESH_CHANGED_FILES,
  type PlanRefreshRecord,
  PlanRefreshRecordSchema,
  type Project,
  type RunState,
  refreshChangedNothing,
  refreshNeeded,
  type Spec,
  SpecSchema,
  TurnStartSchema,
  type Workspace,
} from "@apptoria/core";
import { refreshCall, validateRefresh } from "@apptoria/machines";
import { type Ctx, event, finishStep, gate, leakOptions, runStep } from "../context.js";
import { supervisorTools } from "../handlers/analyzing.js";
import { paths } from "../handlers/paths.js";
import type { Outcome } from "../handlers/types.js";
import { taskBrainView } from "../learning/brain-view.js";
import { renderSpecMarkdown } from "../render/spec-md.js";

/** Run-log folder of the refresh of plan version `n`. */
export const refreshFolder = (n: number) => `01-spec/refresh/v${n}`;
const refreshRecordPath = (n: number) => `${refreshFolder(n)}/refresh.json`;
const specBeforePath = (n: number) => `${refreshFolder(n)}/spec-before.json`;

/**
 * Supplies the project map of milestone 8 item 19 for a refresh. Not built yet; when it is, the
 * caller passes it and the supervisor gets the map with the changed files.
 */
export type ProjectMapSource = (ws: Workspace) => Promise<string | undefined>;

export type RefreshResult =
  /** Nothing to do, or the old plan is kept: build on. */
  | { kind: "build" }
  /** The plan changed: the handler starts again with the refreshed spec. */
  | { kind: "refreshed"; outcome: Outcome }
  /** The daily cap deferred the task. */
  | { kind: "stop"; outcome: Outcome };

async function readRecord(ctx: Ctx, planVersion: number) {
  const parsed = PlanRefreshRecordSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, refreshRecordPath(planVersion)),
  );
  return parsed.success ? parsed.data : undefined;
}

/**
 * Refresh of the plan at build start (milestone 8 item 12). Runs after `prepareBuildStart` moved
 * the task branch to a newer default branch and found the plan still valid with changes in its
 * files: one bounded supervisor call gets the current spec, the files changed on the default
 * branch since the plan, and the project map when there is one. It may edit `affectedFiles`,
 * `captures`, increment descriptions, and criterion routes. A refresh that changes the scope, or
 * fails, keeps the old plan with a warning event. No Operator approval. Re-entrant: one record
 * per plan version and default branch tip.
 */
export async function refreshPlanAtBuildStart(
  ctx: Ctx,
  input: {
    project: Project;
    ws: Workspace;
    state: RunState;
    spec: Spec;
    projectMap?: ProjectMapSource;
  },
): Promise<RefreshResult> {
  const { project, ws, state, spec } = input;
  const { runLog } = ctx.d;
  const turnParsed = TurnStartSchema.safeParse(await runLog.readJson(ctx.ref, paths.turn));
  if (!turnParsed.success) return { kind: "build" };
  const turn = turnParsed.data;
  if (turn.planVersion !== state.planVersion || !refreshNeeded(turn)) return { kind: "build" };
  const previous = await readRecord(ctx, state.planVersion);
  if (previous && previous.startBaseSha === turn.startBaseSha) return { kind: "build" };

  const compared = await ctx.d.host.compare(project, {
    from: turn.planBaseSha,
    to: turn.startBaseSha,
  });
  const inPlan = new Set(turn.changed.map((c) => c.path));
  const all = compared.files.map((f) => ({
    path: f.path,
    status: f.status,
    inPlan: inPlan.has(f.path),
  }));
  // Plan paths first, so a cut list keeps them.
  const ordered = [...all.filter((f) => f.inPlan), ...all.filter((f) => !f.inPlan)];
  const changedOnBase = ordered.slice(0, MAX_REFRESH_CHANGED_FILES);
  const map = input.projectMap ? await input.projectMap(ws) : undefined;
  const record = async (
    fields: Pick<PlanRefreshRecord, "status"> & Partial<PlanRefreshRecord>,
  ): Promise<PlanRefreshRecord> => {
    const doc = PlanRefreshRecordSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      planVersion: state.planVersion,
      planBaseSha: turn.planBaseSha,
      startBaseSha: turn.startBaseSha,
      changedOnBase: changedOnBase.map((f) => f.path),
      changedOnBaseCount: all.length,
      changedInPlan: turn.changed.map((c) => c.path),
      projectMap: map !== undefined,
      createdAt: ctx.d.now().toISOString(),
      ...fields,
    });
    await runLog.writeJson(ctx.ref, refreshRecordPath(state.planVersion), doc, "internal");
    return doc;
  };
  const keepOld = async (status: PlanRefreshRecord["status"], reason: string) => {
    await record({ status, reason });
    await event(ctx, {
      type: "notice",
      step: "plan",
      note: `Warning: plan refresh ${status}; building with the plan as it was: ${reason}`,
      data: { refresh: status },
    });
    return { kind: "build" } as const;
  };

  // Budget: the existing task and daily checks (milestone 8 item 15 adds a class for it).
  const allowed = await gate(ctx, "building", { onTaskLimit: "report" });
  if (!allowed.ok) {
    if (allowed.limit === undefined) return { kind: "stop", outcome: "park" };
    return keepOld("skipped_budget", allowed.limit);
  }

  const folder = refreshFolder(state.planVersion);
  const call = refreshCall({
    task: ctx.task,
    spec,
    planVersion: state.planVersion,
    changedOnBase,
    changedOnBaseCount: all.length,
    mergedTasks: turn.mergedTasks,
    ...(map !== undefined ? { projectMap: map } : {}),
    brain: await taskBrainView(ctx, ws, "supervisor"),
    cwd: ws.path,
    factoryBrainDir: ctx.d.factoryBrainDir,
    ...supervisorTools(ctx, ws),
    validate: (output) => validateRefresh(output, { spec, leakOptions: leakOptions(ctx) }),
  });
  const { result } = await runStep(ctx, call, { folder, remainingUsd: allowed.remainingUsd });
  if (!result.ok) {
    await finishStep(ctx, folder, call, result);
    const why =
      result.reason === "validation"
        ? `the answer did not pass the checks (${result.errors.slice(0, 3).join("; ")})`
        : `the call ended with ${result.reason}`;
    return keepOld("failed", why);
  }
  const applied = applyRefresh(spec, result.output);
  if (applied.problems.length > 0) {
    // Validation already refused these; a scope change that slipped through is thrown away here.
    await finishStep(ctx, folder, call, result);
    return keepOld("discarded", applied.problems.join("; "));
  }
  if (refreshChangedNothing(applied.edits)) {
    await record({ status: "unchanged", edits: applied.edits, reason: result.output.reason });
    await finishStep(ctx, folder, call, result);
    return { kind: "build" };
  }
  // Artifacts before metas (the resume ordering rule): the old spec, the new one, the record.
  await runLog.writeJson(ctx.ref, specBeforePath(state.planVersion), spec, "internal");
  const next = SpecSchema.parse(applied.spec);
  await runLog.writeJson(ctx.ref, paths.spec, next, "internal");
  await runLog.writeText(ctx.ref, paths.specMd, renderSpecMarkdown(next), "internal");
  await record({ status: "applied", edits: applied.edits, reason: result.output.reason });
  await finishStep(ctx, folder, call, result);
  const what = [
    applied.edits.affectedFiles ? "expected files" : "",
    applied.edits.captures ? "screenshots" : "",
    applied.edits.increments.length > 0
      ? `descriptions of ${applied.edits.increments.join(", ")}`
      : "",
    applied.edits.routes.length > 0 ? `routes of ${applied.edits.routes.join(", ")}` : "",
  ].filter((w) => w !== "");
  await event(ctx, {
    type: "notice",
    step: "plan",
    note: `Plan refreshed against the default branch at ${turn.startBaseSha.slice(0, 7)}: ${what.join(", ")}`,
    data: { refresh: "applied", edits: applied.edits },
  });
  return { kind: "refreshed", outcome: "continue" };
}
