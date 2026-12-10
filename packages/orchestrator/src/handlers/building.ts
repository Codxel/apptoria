import {
  acceptedInRound,
  BUILDER_REFLOG_ACTION,
  type BuilderOutput,
  BuildReportSchema,
  builderMovedDefaultBranch,
  CiReportSchema,
  commitAuthorEnv,
  NON_RETRYABLE,
  type Project,
  type SyncRecord,
  type Workspace,
} from "@apptoria/core";
import { builderPolicy, guardFor, type ToolPolicy } from "@apptoria/hooks";
import {
  type BuilderUnit,
  builderCall,
  type FixItem,
  type MachineResult,
  type NotedFinding,
  type SyncFixItem,
} from "@apptoria/machines";
import {
  block,
  brainTools,
  budgetLimitNote,
  type Ctx,
  ensureWorkspace,
  event,
  finishStep,
  gate,
  loadProject,
  moveTask,
  runStep,
  summarize,
} from "../context.js";
import { recordStepFailure, stepFailureNote } from "../failure-note.js";
import { taskBrainView } from "../learning/brain-view.js";
import { recordFailure } from "../learning/failures.js";
import { mergedTasksIn } from "../merged-tasks.js";
import { readAccepted } from "../operator.js";
import { commitAuthorFor } from "../product-traces.js";
import { projectMapFor } from "../project-map.js";
import { requireRunState } from "../run-state.js";
import { syncRoundOf, writeSyncRecord } from "../sync/carry.js";
import { dropPendingApproval, ensureSyncMerge } from "../sync/sync.js";
import { refreshPlanAtBuildStart } from "../turns/refresh.js";
import { prepareBuildStart } from "../turns/start.js";
import { discoverVerification, NO_TEST_COMMAND, type VerifyPlan } from "../verify/discover.js";
import { tail } from "../verify/run-checks.js";
import { readSpec } from "./load.js";
import { paths } from "./paths.js";
import { readReviews, readVerdict } from "./reviewing.js";
import type { Outcome } from "./types.js";
import { type BuildUnit, currentUnit } from "./unit.js";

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

/**
 * The builder's view of a unit. For a fix unit, the changes of `verdict-<round>.json` joined with
 * their findings in verdict order (design 8.4 building). Returns a block note when the verdict
 * cannot be read or cites a finding that is not in the round's reviews.
 */
async function builderUnit(
  ctx: Ctx,
  unit: BuildUnit,
): Promise<{ ok: true; unit: BuilderUnit } | { ok: false; note: string }> {
  if (unit.kind === "increment") {
    return { ok: true, unit: { kind: "increment", index: unit.index } };
  }
  const verdict = await readVerdict(ctx, unit.round);
  if (verdict?.decision !== "changes_requested") {
    return {
      ok: false,
      note: `${unit.id}: no verdict with requested changes for review round ${unit.round}`,
    };
  }
  if (verdict.decidedBy === "factory") {
    // Milestone 7 design 6.6: the round a sync opened.
    const record = await syncRoundOf(ctx, unit.round);
    if (!record) {
      return { ok: false, note: `${unit.id}: the sync record of round ${unit.round} is missing` };
    }
    return {
      ok: true,
      unit: {
        kind: "fix",
        round: unit.round,
        changes: [await syncFixItem(ctx, record, verdict.changes[0]?.instruction ?? "")],
      },
    };
  }
  const reviews = Object.values(await readReviews(ctx, unit.round));
  const byId = new Map(
    reviews.flatMap((r) => r.findings.map((f) => [f.id, { ...f, reviewer: r.reviewer }] as const)),
  );
  // Milestone 8 design item 4: a finding the Operator accepted is not sent to the builder.
  const accepted = acceptedInRound(reviews, unit.round, await readAccepted(ctx));
  const changes: FixItem[] = [];
  const unknown: string[] = [];
  for (const change of verdict.changes) {
    if (change.findingId !== undefined && accepted.has(change.findingId)) continue;
    if (verdict.decidedBy === "operator" && change.findingId === undefined) {
      // An Operator change request (`apptoria reject`): one paragraph of the comments.
      changes.push({ source: "operator", instruction: change.instruction });
      continue;
    }
    const f = change.findingId !== undefined ? byId.get(change.findingId) : undefined;
    if (!f) {
      unknown.push(change.findingId ?? change.instruction);
      continue;
    }
    changes.push({
      findingId: f.id,
      reviewer: f.reviewer,
      severity: f.severity,
      title: f.title,
      detail: f.detail,
      ...(f.file !== undefined ? { file: f.file } : {}),
      ...(f.line !== undefined ? { line: f.line } : {}),
      ...(f.suggestedFix !== undefined ? { suggestedFix: f.suggestedFix } : {}),
      instruction: change.instruction,
    });
  }
  if (unknown.length > 0) {
    return {
      ok: false,
      note: `${unit.id}: the verdict of round ${unit.round} cites findings that are not in its reviews: ${summarize(unknown)}`,
    };
  }
  const asked = new Set(verdict.changes.map((c) => c.findingId));
  const alsoNoted: NotedFinding[] = [...byId.values()]
    .filter(
      (f) =>
        (f.severity === "low" || f.severity === "info") &&
        !asked.has(f.id) &&
        !accepted.has(f.id) &&
        !verdict.outOfScope.includes(f.id),
    )
    .slice(0, MAX_ALSO_NOTED)
    .map((f) => ({
      findingId: f.id,
      ...(f.file !== undefined ? { file: f.file } : {}),
      line: oneLine(f.title),
    }));
  return {
    ok: true,
    unit: {
      kind: "fix",
      round: unit.round,
      changes,
      ...(changes.length > 0 && alsoNoted.length > 0 ? { alsoNoted } : {}),
    },
  };
}

/** Low and info findings shown to the builder of a fix round (milestone 8 design item 3). */
export const MAX_ALSO_NOTED = 20;

function oneLine(text: string, max = 160): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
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

/** building (design 5.2, milestone 2 8.4): one builder run per unit attempt, then the tripwire. */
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

  const builder = await builderUnit(ctx, unit);
  if (!builder.ok) {
    await block(ctx, "building", builder.note);
    return "park";
  }
  if (builder.unit.kind === "fix" && builder.unit.changes.length === 0) {
    // Milestone 8 design items 4 and 5: every requested change was accepted by the Operator, so
    // there is nothing to build; verification records the unit as a fix with no change.
    await event(ctx, {
      type: "notice",
      step: "build",
      note: `${unit.id}: every requested change was accepted by the Operator; nothing to build`,
    });
    await moveTask(ctx, "building", "verifying", `${unit.id}: nothing to build`);
    return "continue";
  }
  const stepClass = unit.kind === "fix" ? "fix" : "build";
  const allowed = await gate(ctx, "building", { step: stepClass });
  if (!allowed.ok) return "park";
  const opened = await ensureWorkspace(ctx);
  const { project } = opened;
  let ws = opened.ws;
  // No other step of this task runs now, so a lock left in the worktree belongs to a git process
  // that was killed with its worker (runner crash or `stop --now`); it would make every commit fail.
  const stale = (await ctx.d.host.releaseStaleLocks?.(ws)) ?? [];
  if (stale.length > 0) {
    await event(ctx, {
      type: "notice",
      step: "build",
      note: `Removed a git lock left by a stopped step: ${stale.join(", ")}`,
    });
  }
  // Milestone 7 design 6.4 and 6.6: a sync round the builder works on.
  if (unit.kind === "fix" && builder.unit.kind === "fix") {
    const record = await syncRoundOf(ctx, unit.round);
    if (record) {
      await startSyncBuild(ctx, { record, project, ws });
      for (const item of builder.unit.changes) {
        if ("source" in item && item.source === "sync") {
          item.mergeInProgress = (await ctx.d.host.mergeState(ws)).inProgress;
        }
      }
    }
  }
  // Milestone 7 design 5.6: an increment starts from the current default branch when the branch
  // has no commit of its own, and the builder hears what changed in the plan's files.
  let changedSincePlan: string | undefined;
  if (unit.kind === "increment") {
    const start = await prepareBuildStart(ctx, { project, ws, state, spec });
    if (!start.ok) return start.outcome;
    ws = start.ws;
    changedSincePlan = start.note;
    // Milestone 8 item 12: the plan is refreshed against the newer default branch first.
    const refreshed = await refreshPlanAtBuildStart(ctx, {
      project,
      ws,
      state: await requireRunState(runLog, ctx.ref),
      spec,
      projectMap: (w) => projectMapFor(ctx, w),
    });
    if (refreshed.kind !== "build") return refreshed.outcome;
  }
  const plan = await discoverVerification({
    host: ctx.d.host,
    project,
    workspace: ws,
    pathExists: ctx.d.pathExists,
  });
  for (const problem of plan.problems)
    await event(ctx, { type: "notice", step: "build", note: problem });

  // Milestone 8 item 27: only project-layer entries in brain_search.
  const brain = brainTools(ctx, ws, { searchLayer: "project" });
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

  // Milestone 8 item 25: the builder's commits carry the product's neutral author.
  const { author } = await commitAuthorFor(ctx, project);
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
      ...(unit.kind === "fix" ? { fixRound: unit.round, verdict: paths.verdict(unit.round) } : {}),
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

  const projectMap = await projectMapFor(ctx, ws);
  const call = builderCall({
    task: ctx.task,
    spec,
    unit: builder.unit,
    attempt: state.attempt,
    ...(ciFailure ? { ciFailure } : {}),
    ...(state.operatorInstructions !== undefined
      ? { operatorInstructions: state.operatorInstructions }
      : {}),
    ...(changedSincePlan !== undefined ? { changedSincePlan } : {}),
    verifyCommands: {
      ...(plan.lint ? { lint: plan.lint } : {}),
      ...(plan.types ? { types: plan.types } : {}),
      test: plan.test ?? NO_TEST_COMMAND,
    },
    brain: await taskBrainView(ctx, ws, "builder"),
    cwd: ws.path,
    guard: guardFor(policy),
    tools: [...policy.tools],
    ...(brain.toolServers.length > 0 ? { toolServers: brain.toolServers } : {}),
    env: { ...commitAuthorEnv(author), GIT_REFLOG_ACTION: BUILDER_REFLOG_ACTION },
    ...(projectMap !== undefined ? { projectMap } : {}),
  });
  const { result, denials } = await runStep(ctx, call, {
    folder,
    remainingUsd: allowed.remainingUsd,
  });

  // Tripwire (milestone 7 design 5.9): the default branch may move during a build when another
  // task of the product merges. It blocks only for a move the builder could have made.
  const mainAfter = await ctx.d.host.branchSha(project, ws.baseRef);
  if (mainAfter !== mainBefore) {
    const moved = await defaultBranchMove(ctx, project, ws, mainBefore, mainAfter, author.email);
    if (moved.builder) {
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
    await event(ctx, {
      type: "notice",
      step: "build",
      note: `The default branch moved during the build${moved.merged.length > 0 ? ` (${moved.merged.join(", ")} merged)` : ""}`,
      data: { before: mainBefore ?? null, after: mainAfter ?? null },
    });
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
    await block(ctx, "building", await budgetLimitNote(ctx, "building", stepClass));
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

/**
 * Who moved the default branch during a builder step (milestone 7 design 5.9): `builder` when it
 * went backwards, gained a commit of this task's own branch or a merge of one, shows a move with
 * the builder's reflog action, or gained a plain commit with the builder's identity (when that is
 * not the product repo's own identity); otherwise the tasks whose merges it gained.
 */
async function defaultBranchMove(
  ctx: Ctx,
  project: Project,
  ws: Workspace,
  before: string | undefined,
  after: string | undefined,
  builderEmail: string,
): Promise<{ builder: boolean; merged: string[] }> {
  if (before === undefined || after === undefined) return { builder: true, merged: [] };
  try {
    const moves = await ctx.d.host.defaultBranchMoves(project, { from: before, to: after });
    const own = (await ctx.d.host.commitsSince(ws, ws.baseSha)).map((c) => c.sha);
    // Milestone 8 item 25: with the repo's own identity as author, the reflog tells who moved it.
    const operator = await ctx.d.host.repoIdentity?.(project).catch(() => undefined);
    const branchLog = await ctx.d.host
      .branchLog?.(project, { branch: ws.baseRef, sinceSha: before })
      .catch(() => undefined);
    const builder = builderMovedDefaultBranch({
      moves,
      builderEmail,
      ownCommits: own,
      operatorEmail: operator?.email,
      branchLog,
    });
    const merged = await mergedTasksIn(ctx, project, moves.commits);
    return { builder, merged: merged.map((m) => m.taskId) };
  } catch {
    // When the move cannot be read, the check fails closed, as before milestone 7.
    return { builder: true, merged: [] };
  }
}

/** The cap of the default branch's patch in a sync item, like the note of design 5.6. */
const THEIR_CHANGES_MAX_CHARS = 12_000;
const OUTPUT_TAIL_MAX_CHARS = 3_000;

/** The builder's item of a sync round (milestone 7 design 6.6), from the sync record. */
async function syncFixItem(
  ctx: Ctx,
  record: SyncRecord,
  instruction: string,
): Promise<SyncFixItem> {
  const project = await loadProject(ctx);
  let theirChanges: string | undefined;
  if (record.common.length > 0) {
    try {
      const compared = await ctx.d.host.compare(project, {
        from: record.oldBaseSha,
        to: record.defaultSha,
        paths: record.common,
        patch: true,
      });
      const patch = compared.patch ?? "";
      theirChanges =
        patch.length > THEIR_CHANGES_MAX_CHARS
          ? `${patch.slice(0, THEIR_CHANGES_MAX_CHARS)}\n[cut at ${THEIR_CHANGES_MAX_CHARS} characters; open the files for the rest]`
          : patch;
    } catch {
      theirChanges = undefined;
    }
  }
  let outputTail: string | undefined;
  if (
    record.integrateReason === "regenerate_failed" ||
    record.integrateReason === "install_failed"
  ) {
    const log = (await ctx.d.runLog.readText(ctx.ref, paths.syncInstallLog(record.round))) ?? "";
    outputTail = log.length > OUTPUT_TAIL_MAX_CHARS ? log.slice(-OUTPUT_TAIL_MAX_CHARS) : log;
  }
  return {
    source: "sync",
    reason: record.integrateReason ?? "tests_failed",
    instruction: instruction || "Keep both changes working.",
    defaultBranch: record.defaultBranch,
    defaultSha: record.defaultSha,
    mergeInProgress: record.status === "conflicted",
    commonFiles: record.common,
    conflicts: record.conflicts,
    refusals: record.shared
      .filter((s) => s.result === "refused")
      .map((s) => `${s.path}: ${s.detail ?? "not combined by rule"}`),
    ...(theirChanges ? { theirChanges } : {}),
    ...(outputTail ? { outputTail } : {}),
  };
}

/**
 * Before the builder works on a sync round (milestone 7 design 6.4 and 6.6): a round verified red
 * after a sync with no builder becomes an integration (`tests_failed`, the pending approval is
 * dropped, one `sync_integrate` record), and a merge that should be in progress but was lost is
 * started again from the current head.
 */
async function startSyncBuild(
  ctx: Ctx,
  input: { record: SyncRecord; project: Project; ws: Workspace },
): Promise<void> {
  let record = input.record;
  if (!record.builder) {
    record = await writeSyncRecord(ctx, {
      ...record,
      builder: true,
      integrateReason: record.integrateReason ?? "tests_failed",
    });
    await recordFailure(ctx, {
      kind: "sync_integrate",
      step: "build",
      code: "tests_failed",
      reason: "sync needs the builder: tests_failed",
      summary: `Sync ${record.n}: verification failed after the sync; back to the builder`,
    });
    await dropPendingApproval(ctx);
  }
  await ensureSyncMerge(ctx, { record, project: input.project, ws: input.ws });
}

/**
 * The block note of a builder that needs clarification. Milestone 8 item 31: the questions in
 * full (status wraps them), up to a generous bound that only a runaway answer reaches.
 */
function clarificationNote(report: Pick<BuilderOutput, "scopeQuestions" | "summary">): string {
  const questions = report.scopeQuestions.length > 0 ? report.scopeQuestions : [report.summary];
  return `Builder needs clarification: ${summarize(questions, 4000)}`;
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
