import {
  type BuilderOutput,
  BuildReportSchema,
  CiReportSchema,
  NON_RETRYABLE,
  type Workspace,
} from "@apptoria/core";
import { builderPolicy, guardFor, type ToolPolicy } from "@apptoria/hooks";
import { type BuilderUnit, builderCall, type MachineResult } from "@apptoria/machines";
import { budgetNote, computeCost } from "../budget.js";
import {
  block,
  brainRoots,
  brainTools,
  type Ctx,
  ensureWorkspace,
  event,
  finishStep,
  gate,
  moveTask,
  runStep,
  summarize,
} from "../context.js";
import { recordStepFailure, stepFailureNote } from "../failure-note.js";
import { requireRunState } from "../run-state.js";
import { discoverVerification, NO_TEST_COMMAND, type VerifyPlan } from "../verify/discover.js";
import { tail } from "../verify/run-checks.js";
import { readSpec } from "./load.js";
import { paths } from "./paths.js";
import type { Outcome } from "./types.js";
import { type BuildUnit, currentUnit } from "./unit.js";

/** Git identity of the builder's commits (design 5.2 building step 3). */
export const BUILDER_GIT_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_AUTHOR_NAME: "ApptorIA Builder",
  GIT_COMMITTER_NAME: "ApptorIA Builder",
  GIT_AUTHOR_EMAIL: "builder@apptoria.invalid",
  GIT_COMMITTER_EMAIL: "builder@apptoria.invalid",
});

/** Denied tool calls in one builder run that stop the task. */
export const MAX_DENIED_TOOL_CALLS = 10;
export const TRIPWIRE_NOTE = "Security: the default branch moved during the build";
const INSTALL_TIMEOUT_MS = 10 * 60_000;

async function ciFailureFor(ctx: Ctx, path: string | undefined) {
  if (!path) return undefined;
  const parsed = CiReportSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, path));
  if (!parsed.success) return undefined;
  const failed = parsed.data.checks.filter((c) => c.status === "failed");
  return {
    summary: failed
      .map(
        (c) =>
          `${c.name} failed${c.exitCode !== undefined && c.exitCode !== null ? ` (exit ${c.exitCode})` : ""}${c.reason ? `: ${c.reason}` : ""}`,
      )
      .join("\n"),
    tail: failed
      .map(
        (c) =>
          `--- ${c.name}${c.command ? ` (${c.command})` : ""} ---\n${tail(c.outputTail, 3000)}`,
      )
      .join("\n\n"),
  };
}

async function maybeInstall(ctx: Ctx, ws: Workspace, plan: VerifyPlan): Promise<void> {
  if (!plan.install) return;
  const result = await ctx.d.commands.run({
    cwd: ws.path,
    command: plan.install,
    timeoutMs: INSTALL_TIMEOUT_MS,
    env: { CI: "1" },
  });
  await ctx.d.runLog.writeText(
    ctx.ref,
    "02-build/install.log",
    `$ ${plan.install}\n${result.output}`,
    "internal",
  );
  if (result.exitCode !== 0) {
    await event(ctx, {
      type: "notice",
      step: "build",
      note: `Dependency install before the first build failed (exit ${result.exitCode}); verification will retry it`,
    });
  }
}

/** The builder's view of a unit. Fix units get their review fixes in milestone 2 WP10. */
function builderUnit(unit: BuildUnit): BuilderUnit {
  if (unit.kind === "increment") return { kind: "increment", index: unit.index };
  throw new Error(`Fix unit ${unit.id} cannot be built yet: review fixes are not wired`);
}

function failedOutput(
  result: Extract<MachineResult<unknown>, { ok: false }>,
  denials: Parameters<typeof stepFailureNote>[2],
): BuilderOutput {
  return {
    status: "failed",
    summary: stepFailureNote("The builder step failed", result, denials),
    testsAdded: [],
    criteriaCovered: [],
    scopeQuestions: [],
  };
}

/** building (design 5.2): one builder run per increment attempt, then the tripwire. */
export async function handleBuilding(ctx: Ctx): Promise<Outcome> {
  const { runLog } = ctx.d;
  const state = await requireRunState(runLog, ctx.ref);
  const spec = await readSpec(ctx);
  const unit = currentUnit(spec, state);
  const folder = paths.build(unit.id, state.attempt);

  const existing = BuildReportSchema.safeParse(
    await runLog.readJson(ctx.ref, `${folder}/build-report.json`),
  );
  if (existing.success) {
    // Built before a crash: finish the outcome without running the builder again.
    if (existing.data.status === "needs_clarification") {
      await block(ctx, "building", clarificationNote(existing.data));
      return "park";
    }
    await moveTask(ctx, "building", "verifying", `${unit.id} attempt ${state.attempt} built`);
    return "continue";
  }

  const allowed = await gate(ctx, "building");
  if (!allowed.ok) return "park";
  const { project, ws } = await ensureWorkspace(ctx);
  const plan = await discoverVerification({
    host: ctx.d.host,
    project,
    workspace: ws,
    pathExists: ctx.d.pathExists,
  });
  for (const problem of plan.problems)
    await event(ctx, { type: "notice", step: "build", note: problem });

  const brain = brainTools(ctx, ws);
  let policy: ToolPolicy;
  try {
    policy = builderPolicy({
      worktree: ws.path,
      extraAllow: plan.extraAllow,
      mcpTools: brain.mcpTools,
    });
  } catch (error) {
    await block(ctx, "building", `brain/factory.json: ${(error as Error).message}`);
    return "park";
  }
  if (unit.kind === "increment" && unit.index === 0 && state.attempt === 1) {
    await maybeInstall(ctx, ws, plan);
  }

  const mainBefore = await ctx.d.host.branchSha(project, ws.baseRef);
  const before = await ctx.d.host.head(ws);
  const ciFailure = await ciFailureFor(ctx, state.lastCiFailure);
  await runLog.writeJson(
    ctx.ref,
    `${folder}/input.json`,
    {
      schemaVersion: 1,
      taskId: ctx.task.id,
      incrementId: unit.id,
      attempt: state.attempt,
      branch: ws.branch,
      headShaBefore: before.sha,
      defaultBranch: ws.baseRef,
      defaultBranchSha: mainBefore ?? null,
      verifyCommands: {
        lint: plan.lint ?? null,
        types: plan.types ?? null,
        test: plan.test ?? null,
      },
      ...(state.operatorInstructions !== undefined
        ? { operatorInstructions: state.operatorInstructions }
        : {}),
      ...(state.lastCiFailure !== undefined ? { lastCiFailure: state.lastCiFailure } : {}),
    },
    "internal",
  );

  const call = builderCall({
    task: ctx.task,
    spec,
    unit: builderUnit(unit),
    attempt: state.attempt,
    ...(ciFailure ? { ciFailure } : {}),
    ...(state.operatorInstructions !== undefined
      ? { operatorInstructions: state.operatorInstructions }
      : {}),
    verifyCommands: {
      ...(plan.lint ? { lint: plan.lint } : {}),
      ...(plan.types ? { types: plan.types } : {}),
      test: plan.test ?? NO_TEST_COMMAND,
    },
    brain: await ctx.d.brain.snapshot(brainRoots(ctx, ws)),
    cwd: ws.path,
    guard: guardFor(policy),
    tools: [...policy.tools],
    ...(brain.toolServers.length > 0 ? { toolServers: brain.toolServers } : {}),
    env: { ...BUILDER_GIT_ENV },
  });
  const { result, denials } = await runStep(ctx, call, {
    folder,
    remainingUsd: allowed.remainingUsd,
  });

  // Tripwire: an independent check that nothing moved the default branch.
  const mainAfter = await ctx.d.host.branchSha(project, ws.baseRef);
  if (mainAfter !== mainBefore) {
    await finishStep(ctx, folder, call, result);
    await event(ctx, {
      type: "hook_denied",
      step: "build",
      machine: "builder",
      note: TRIPWIRE_NOTE,
      data: {
        ruleId: "tripwire_default_branch",
        branch: ws.baseRef,
        before: mainBefore ?? null,
        after: mainAfter ?? null,
      },
    });
    await block(ctx, "building", TRIPWIRE_NOTE);
    return "park";
  }

  const report = await composeReport(ctx, ws, {
    output: result.ok ? result.output : failedOutput(result, denials),
    incrementId: unit.id,
    attempt: state.attempt,
    headShaBefore: before.sha,
  });
  await runLog.writeJson(ctx.ref, `${folder}/build-report.json`, report, "internal");
  await finishStep(ctx, folder, call, result);

  const denied = Math.max(0, ...result.metas.map((m) => m.deniedToolCalls));
  if (denied >= MAX_DENIED_TOOL_CALLS) {
    await block(
      ctx,
      "building",
      `Repeated hook blocks: ${denied} tool calls denied in one builder run`,
    );
    return "park";
  }
  if (!result.ok && result.reason === "budget_exceeded") {
    await block(ctx, "building", budgetNote(await computeCost(runLog, ctx.ref, ctx.task)));
    return "park";
  }
  if (!result.ok && NON_RETRYABLE.has(result.cause)) {
    // Verifying and another builder attempt cannot fix this cause (design 5.3): stop now.
    const note = await recordStepFailure(
      ctx,
      `${unit.id} attempt ${state.attempt}: the builder step failed`,
      call,
      result,
      denials,
    );
    await block(ctx, "building", note);
    return "park";
  }
  if (report.status === "needs_clarification") {
    await block(ctx, "building", clarificationNote(report));
    return "park";
  }
  await moveTask(ctx, "building", "verifying", `${unit.id} attempt ${state.attempt} built`);
  return "continue";
}

function clarificationNote(report: Pick<BuilderOutput, "scopeQuestions" | "summary">): string {
  const questions = report.scopeQuestions.length > 0 ? report.scopeQuestions : [report.summary];
  return `Builder needs clarification: ${summarize(questions)}`;
}

async function composeReport(
  ctx: Ctx,
  ws: Workspace,
  input: { output: BuilderOutput; incrementId: string; attempt: number; headShaBefore: string },
) {
  const after = await ctx.d.host.head(ws);
  const commits = await ctx.d.host.commitsSince(ws, input.headShaBefore);
  const filesChanged = await ctx.d.host.changedFiles(ws, input.headShaBefore);
  return BuildReportSchema.parse({
    ...input.output,
    schemaVersion: 1,
    taskId: ctx.task.id,
    incrementId: input.incrementId,
    attempt: input.attempt,
    branch: ws.branch,
    baseSha: ws.baseSha,
    headShaBefore: input.headShaBefore,
    headShaAfter: after.sha,
    commits,
    filesChanged,
  });
}
