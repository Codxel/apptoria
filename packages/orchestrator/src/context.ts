import { existsSync } from "node:fs";
import type {
  AgentRunner,
  AgentRunResult,
  AgentToolServer,
  BrainEntryIndex,
  BrainReader,
  BrainRoots,
  CommandRunner,
  CostLedger,
  EngineCatalog,
  FactoryConfig,
  FailureStore,
  FileClaimStore,
  IntakeChannel,
  IntakeCursors,
  IntakeLedger,
  LeakOptions,
  LearnedBrainStore,
  MergeGateStatus,
  Notifier,
  PreviewStore,
  Project,
  ProjectHost,
  ProjectLocks,
  ProjectRegistry,
  RequesterChannel,
  RunLog,
  RuntimeEnv,
  ScreenshotCapturer,
  StepClass,
  StepMeta,
  Task,
  TaskQueue,
  TaskRef,
  TaskState,
  TaskStore,
  Workspace,
} from "@apptoria/core";
import { mcpToolName, taskBranchName } from "@apptoria/core";
import { type MachineCall, type MachineResult, runMachine } from "@apptoria/machines";
import {
  budgetNote,
  checkLimits,
  computeCost,
  cutStepNote,
  dailyCapUsd,
  dailyGate,
  nextLocalMidnight,
  reserveFor,
  startOfLocalDay,
  toSpendEntry,
  writeCost,
} from "./budget.js";
import { recordDenials, recordFailure } from "./learning/failures.js";
import { requireRunState, updateRunState, without, writeRunState } from "./run-state.js";
import { appendEvent, type EventInput, move } from "./transitions.js";

/** Everything the orchestrator talks to. Ports only: adapters are chosen by the caller. */
export type OrchestratorDeps = {
  store: TaskStore;
  projects: ProjectRegistry;
  host: ProjectHost;
  runLog: RunLog;
  brain: BrainReader;
  /** Engine catalog: routes each request by its provider and describes every engine. */
  agents: EngineCatalog;
  commands: CommandRunner;
  channel: RequesterChannel;
  notifier: Notifier;
  config: FactoryConfig;
  /** `env.factoryBrainDir` must be set (the CLI resolves the installed `brain/` folder). */
  env: RuntimeEnv;
  now?: () => Date;
  /** Local file check for the workspace (node_modules). Defaults to `fs.existsSync`. */
  pathExists?: (path: string) => boolean;
  /**
   * Builds the brain tool server for one workspace (`createBrainToolServer` from
   * `@apptoria/brain-mcp`, wired by the caller). Without it, agents get no brain tools and read
   * the brain as files only.
   */
  brainTools?: (input: {
    reader: BrainReader;
    roots: BrainRoots;
    /** Only this layer in `brain_search` (milestone 8 item 27). */
    searchLayer?: "factory" | "project";
  }) => AgentToolServer;
  /** UI screenshots for the ui and ux reviewers. Defaults to one that always skips. */
  screenshots?: ScreenshotCapturer;
  /**
   * The spend ledger (milestone 3 design 8): every step meta is recorded in it, and the daily
   * cap reads today's spend from it. Without it there is no daily cap.
   */
  ledger?: CostLedger;
  /** Keeps a task out of the runner's queue until a time (the daily cap defers to midnight). */
  queue?: Pick<TaskQueue, "defer"> & Partial<Pick<TaskQueue, "enqueue">>;
  /**
   * Failure records indexed across tasks (milestone 5 design 4.2). Without it the run folder is
   * still written; an index error becomes one notice and never fails a step.
   */
  failures?: FailureStore;
  /** Proposed brain entries indexed across tasks (milestone 5). Optional, like `failures`. */
  brainIndex?: BrainEntryIndex;
  /** One brain change per product at a time (milestone 5 design 7.4). */
  locks: ProjectLocks;
  /** How long a brain change waits for the product's brain lock. Default 60 s; tests shorten it. */
  brainLockWaitMs?: number;
  /** Factory-scope entries the factory learned, outside the tracked brain (milestone 5 design 7.6). */
  learned?: LearnedBrainStore;
  /**
   * Channels requests come from besides the terminal (milestone 5 design 10). The runner polls
   * them once a minute when the list is not empty; `compose()` passes an empty list in phase 1.
   */
  intakeChannels?: readonly IntakeChannel[];
  /** Which task an external request became (milestone 5 design 10). Needed by `intake`. */
  intakeLedger?: IntakeLedger;
  /** The channels' poll cursors (milestone 5 design 10). Needed by `pollIntake`. */
  intakeCursors?: IntakeCursors;
  /**
   * Secret values of the environment (`secretNeedles`), masked in failure summaries (milestone 5
   * design 5.4). The CLI passes them; without them only paths are scrubbed.
   */
  secrets?: readonly string[];
  /**
   * Live state of local previews (milestone 6 design 6.2). Without it no preview is recorded,
   * as if previews were off.
   */
  previews?: PreviewStore;
  /**
   * Whether a background runner is live to serve previews (milestone 6 design 5.3 step 7). The
   * CLI wires it; without it no "not served" notice is sent.
   */
  runnerLive?: () => Promise<boolean>;
  /**
   * Who holds which files of a product, and the line of tasks that wait (milestone 7 design 5.4).
   * Without it there are no turns: every approved plan builds at once.
   */
  claims?: FileClaimStore;
};

/** The capturer used when none is given: every capture is skipped as not configured. */
export const NOT_CONFIGURED_CAPTURER: ScreenshotCapturer = {
  capture: async () => ({
    status: "skipped",
    code: "not_configured",
    reason: "no screenshot capturer is configured",
  }),
};

export type Resolved = Omit<OrchestratorDeps, "now" | "pathExists" | "screenshots"> & {
  now: () => Date;
  pathExists: (path: string) => boolean;
  screenshots: ScreenshotCapturer;
  factoryBrainDir: string;
  /** Model ids, fallback model ids, and provider names from the config: forbidden in client artifacts. */
  internalTerms: string[];
};

export function resolveDeps(deps: OrchestratorDeps): Resolved {
  const factoryBrainDir = deps.env.factoryBrainDir;
  if (!factoryBrainDir) {
    throw new Error("env.factoryBrainDir is not set; the orchestrator needs the factory brain");
  }
  const internalTerms = new Set<string>();
  for (const machine of Object.values(deps.config.machines)) {
    internalTerms.add(machine.model);
    internalTerms.add(machine.provider);
    if (machine.fallback) {
      internalTerms.add(machine.fallback.model);
      internalTerms.add(machine.fallback.provider);
    }
  }
  return {
    ...deps,
    now: deps.now ?? (() => new Date()),
    pathExists: deps.pathExists ?? existsSync,
    screenshots: deps.screenshots ?? NOT_CONFIGURED_CAPTURER,
    factoryBrainDir,
    internalTerms: [...internalTerms],
  };
}

/** One task being driven. */
export type Ctx = { d: Resolved; task: Task; ref: TaskRef };

export function refOf(task: Pick<Task, "tenantId" | "id">): TaskRef {
  return { tenantId: task.tenantId, taskId: task.id };
}

export function leakOptions(ctx: Ctx): LeakOptions {
  return { extraTerms: ctx.d.internalTerms, requesterText: ctx.task.description };
}

export async function event(ctx: Ctx, input: EventInput): Promise<void> {
  await appendEvent(ctx.d.runLog, ctx.task, input, ctx.d.now);
}

export async function moveTask(ctx: Ctx, from: TaskState, to: TaskState, note?: string) {
  return move(ctx.d, ctx.task, from, to, note);
}

/** Every move into `blocked` records where it came from (run.json first, then the move). */
export async function block(ctx: Ctx, from: TaskState, note: string): Promise<void> {
  await updateRunState(ctx.d.runLog, ctx.ref, (s) => ({ ...s, blockedFrom: from }));
  await moveTask(ctx, from, "blocked", note);
  await ctx.d.notifier.notify({ taskId: ctx.task.id, level: "blocked", message: note });
}

export async function loadProject(ctx: Ctx): Promise<Project> {
  const project = await ctx.d.projects.get({
    tenantId: ctx.task.tenantId,
    projectId: ctx.task.projectId,
  });
  if (!project) throw new Error(`Project ${ctx.task.projectId} is not registered`);
  return project;
}

/**
 * The task worktree, created on first use and saved in run.json. Idempotent. A saved worktree
 * whose folder is gone (deleted by hand, or a run folder restored from a backup) is recreated
 * from the task branch, keeping the recorded base, and run.json is rewritten (self-heal).
 */
export async function ensureWorkspace(ctx: Ctx): Promise<{ project: Project; ws: Workspace }> {
  const project = await loadProject(ctx);
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  if (state.workspace) {
    if (ctx.d.pathExists(state.workspace.path)) return { project, ws: state.workspace };
    const fresh = await ctx.d.host.ensureWorkspace(project, {
      taskId: ctx.task.id,
      branch: state.workspace.branch,
    });
    const ws: Workspace = { ...state.workspace, path: fresh.path };
    await writeRunState(ctx.d.runLog, ctx.ref, { ...state, workspace: ws });
    return { project, ws };
  }
  const ws = await ctx.d.host.ensureWorkspace(project, {
    taskId: ctx.task.id,
    branch: taskBranchName(ctx.task.id, ctx.task.title),
  });
  await writeRunState(ctx.d.runLog, ctx.ref, { ...state, workspace: ws });
  await ensureMergeGate(ctx, project);
  return { project, ws };
}

/** Statuses that need no word to the Operator: the product is protected, or the hooks are off. */
const QUIET_GATE_STATUSES: ReadonlySet<MergeGateStatus["status"]> = new Set([
  "installed",
  "updated",
  "current",
  "disabled",
]);

/** The notice for a product the merge hooks could not protect (milestone 4 design 8.2). */
export function mergeGateNote(status: MergeGateStatus): string {
  const why = status.detail ? `: ${status.detail}` : "";
  switch (status.status) {
    case "foreign_hooks_path":
    case "foreign_hook":
      return `Merge hooks not installed${why}. Hand merges of factory branches are not checked; run "apptoria hooks install --print" for the line to add to the product's own hook`;
    default:
      return `Merge hooks not installed (${status.status})${why}. Hand merges of factory branches are not checked`;
  }
}

/**
 * Makes the product enforce the risk gate the first time a task gets a worktree (milestone 4
 * design 8.2). Never fails the task: a product that cannot be protected, or an error, becomes
 * one notice.
 */
async function ensureMergeGate(ctx: Ctx, project: Project): Promise<void> {
  const host = ctx.d.host;
  if (!host.ensureMergeGate) return;
  let status: MergeGateStatus;
  try {
    status = await host.ensureMergeGate(project);
  } catch (error) {
    status = {
      status: "unsupported",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (QUIET_GATE_STATUSES.has(status.status)) return;
  await event(ctx, {
    type: "notice",
    note: mergeGateNote(status),
    data: { mergeGate: status.status },
  });
}

/**
 * The brain roots of a workspace: the factory layer (with the learned folder of milestone 5
 * design 7.6 when a store is wired) and the project's `brain/`.
 */
export function brainRoots(ctx: Ctx, ws: Workspace): BrainRoots {
  const learned = ctx.d.learned?.dir();
  return {
    factoryBrainDir: ctx.d.factoryBrainDir,
    projectRoot: ws.path,
    ...(learned !== undefined ? { factoryLearnedDir: learned } : {}),
  };
}

/**
 * The brain tool server for this workspace and the full names of its tools, for the agent run
 * and the guard's `mcpTools` (milestone 2 design 6.2). Empty when no server is wired.
 */
export function brainTools(
  ctx: Ctx,
  ws: Workspace,
  options: { searchLayer?: "factory" | "project" } = {},
): { toolServers: AgentToolServer[]; mcpTools: string[] } {
  const make = ctx.d.brainTools;
  if (!make) return { toolServers: [], mcpTools: [] };
  const server = make({
    reader: ctx.d.brain,
    roots: brainRoots(ctx, ws),
    ...(options.searchLayer !== undefined ? { searchLayer: options.searchLayer } : {}),
  });
  return {
    toolServers: [server],
    mcpTools: server.tools.map((t) => mcpToolName(server.name, t.name)),
  };
}

/**
 * Budget, active-duration, and daily cap gate before an agent step. Blocks the task and returns
 * false when a task limit is reached; with `onTaskLimit: "report"` it returns the limit's note as
 * `limit` instead of blocking. At the daily cap the task is not blocked: it is deferred to
 * the next local midnight with one notice, and the handler parks (design section 8). Otherwise
 * returns the money the step may use: the task remainder, never more than what is left today.
 */
export async function gate(
  ctx: Ctx,
  from: TaskState,
  options: {
    onTaskLimit?: "block" | "report";
    /**
     * The step class (or the classes of steps that run together) whose reserve must be left
     * (milestone 8 item 15). Without it only the minimum step budget is checked.
     */
    step?: StepClass | readonly StepClass[];
  } = {},
): Promise<{ ok: true; remainingUsd: number } | { ok: false; limit?: string }> {
  const cost = await computeCost(ctx.d.runLog, ctx.ref, ctx.task);
  const check = checkLimits(
    cost,
    ctx.d.config,
    options.step !== undefined ? { taskId: ctx.task.id, steps: options.step } : undefined,
  );
  if (!check.ok) {
    await recordLimit(ctx, from, check.note);
    if (check.reserve) {
      await event(ctx, {
        type: "notice",
        note: check.note,
        data: { reason: "budget_reserve", ...check.reserve },
      });
    }
    // `report` (the risk step, milestone 4 design 6.2): the caller records the limit and goes on.
    if (options.onTaskLimit === "report") return { ok: false, limit: check.note };
    await block(ctx, from, check.note);
    return { ok: false };
  }
  const taskLeft = ctx.task.budgetUsd - cost.totalUsd;
  const cap = dailyCapUsd(ctx.d.config, ctx.d.env);
  if (cap === undefined || !ctx.d.ledger) return { ok: true, remainingUsd: taskLeft };
  const now = ctx.d.now();
  const today = await ctx.d.ledger.total({
    tenantId: ctx.task.tenantId,
    since: startOfLocalDay(now).toISOString(),
  });
  const daily = dailyGate(today, cap);
  if (daily.ok) return { ok: true, remainingUsd: Math.min(taskLeft, daily.remainingUsd) };
  const until = nextLocalMidnight(now).toISOString();
  await recordLimit(ctx, from, daily.note);
  await ctx.d.queue?.defer(ctx.task.tenantId, ctx.task.id, until, daily.note);
  await event(ctx, { type: "notice", note: `${daily.note}; waits until ${until}` });
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `${ctx.task.id} waits until local midnight: ${daily.note}`,
  });
  return { ok: false };
}

/** A `limit` failure record (milestone 5 design 5.1): a task budget, duration, or daily cap. */
export async function recordLimit(
  ctx: Ctx,
  from: TaskState,
  note: string,
  code?: "budget_cut",
): Promise<void> {
  await recordFailure(ctx, {
    kind: "limit",
    step: from,
    reason: note,
    ...(code !== undefined ? { code } : {}),
  });
}

/**
 * The note of a step that ran out of task budget, with its `limit` failure record (milestone 5
 * design 5.1). Call it where a `budget_exceeded` result blocks or skips a step. A step cut while
 * it ran is a factory defect (milestone 8 item 34: its reserve was too small); `beforeStart`
 * marks a step that never started.
 */
export async function budgetLimitNote(
  ctx: Ctx,
  from: TaskState,
  step?: StepClass | readonly StepClass[],
  options: { beforeStart?: boolean } = {},
): Promise<string> {
  const cost = await computeCost(ctx.d.runLog, ctx.ref, ctx.task);
  const note =
    step !== undefined
      ? cutStepNote(cost, ctx.task.id, reserveFor(ctx.d.config, step))
      : budgetNote(cost);
  await recordLimit(ctx, from, note, options.beforeStart ? undefined : "budget_cut");
  return note;
}

type Denial = AgentRunResult["deniedToolCalls"][number];

/**
 * Runs one agent step through `runMachine` and records `step_started`, `hook_denied`, and the
 * transcript. Metas are not written here: the caller writes its artifacts first, then calls
 * `finishStep` (resume ordering rule).
 *
 * When `lastFailure` in `run.json` names this step and machine, the step runs in probe mode (one
 * engine run, no retry), so a plain resume after a failure costs at most one run. A successful
 * run of that step clears `lastFailure` (milestone 2 design 5.4).
 */
export async function runStep<T>(
  ctx: Ctx,
  call: MachineCall<T>,
  opts: { folder: string; remainingUsd: number },
): Promise<{ result: MachineResult<T>; denials: Denial[] }> {
  const denials: Denial[] = [];
  const inner = ctx.d.agents;
  const recording: AgentRunner = {
    async run(request) {
      const result = await inner.run(request);
      denials.push(...result.deniedToolCalls);
      return result;
    },
  };
  let chain: Promise<void> = Promise.resolve();
  const transcript = `${opts.folder}/transcript.jsonl`;
  const onMessage = (line: string) => {
    const single = line.replace(/\r?\n/g, " ");
    chain = chain.then(() => ctx.d.runLog.appendLine(ctx.ref, transcript, single));
  };
  const before = await requireRunState(ctx.d.runLog, ctx.ref);
  const last = before.lastFailure;
  const probe = last !== undefined && last.step === call.step && last.machine === call.machine;
  await event(ctx, {
    type: "step_started",
    step: call.step,
    machine: call.machine,
    ...(call.mode ? { note: call.mode } : {}),
    ...(probe ? { data: { probe: true } } : {}),
  });
  const result = await runMachine(
    {
      runner: recording,
      config: ctx.d.config,
      task: ctx.task,
      remainingBudgetUsd: opts.remainingUsd,
      now: ctx.d.now,
      onMessage,
      ...(probe ? { probe: true } : {}),
    },
    call,
  );
  await chain;
  // Milestone 8 item 21: a field over its format limit was trimmed, not rejected.
  for (const t of result.ok ? (result.trimmed ?? []) : []) {
    await event(ctx, {
      type: "output.trimmed",
      step: call.step,
      machine: call.machine,
      note: `${t.field}: ${t.originalLength} cut to ${t.limit}`,
      data: { field: t.field, originalLength: t.originalLength, limit: t.limit },
    });
  }
  if (probe && result.ok) {
    await updateRunState(ctx.d.runLog, ctx.ref, (s) => without(s, "lastFailure"));
  }
  for (const denial of denials) {
    await event(ctx, {
      type: "hook_denied",
      step: call.step,
      machine: call.machine,
      note: `${denial.ruleId}: ${denial.reason}`,
      data: { tool: denial.tool, ruleId: denial.ruleId },
    });
  }
  // Milestone 5 design 5.1: recorded whether or not the step succeeded.
  await recordDenials(ctx, call, denials);
  return { result, denials };
}

/**
 * Writes the metas of a finished step (final attempt as `meta.json`, the others as
 * `meta.attempt-K.json`, never overwriting an earlier run of the same step), rewrites
 * `cost.json`, and records `step_finished`.
 */
export async function finishStep(
  ctx: Ctx,
  folder: string,
  call: { step: string; machine: StepMeta["machine"] },
  result: MachineResult<unknown>,
): Promise<void> {
  await writeStepMetas(ctx.d.runLog, ctx.ref, folder, result.metas, spendHook(ctx));
  await writeCost(ctx.d.runLog, ctx.ref, ctx.task);
  const last = result.metas.at(-1);
  await event(ctx, {
    type: "step_finished",
    step: call.step,
    machine: call.machine,
    costUsd: result.costUsd,
    note: result.ok ? "success" : result.reason,
    ...(last ? { data: { attempts: result.metas.length, model: last.model } } : {}),
  });
}

/** Where `writeStepMetas` records spend, and how it reports a ledger failure. */
export type SpendHook = { ledger: CostLedger; onError: (message: string) => Promise<void> };

/** The spend hook of a task being driven, when a ledger is configured. */
export function spendHook(ctx: Ctx): SpendHook | undefined {
  const { ledger } = ctx.d;
  if (!ledger) return undefined;
  return {
    ledger,
    onError: (message) =>
      event(ctx, { type: "notice", note: `Spend ledger not updated: ${message}` }).catch(
        () => undefined,
      ),
  };
}

/**
 * Writes the metas of one step run and then records them in the spend ledger. The meta files
 * stay the truth: a ledger failure is reported through `spend.onError` and never fails the step
 * (`apptoria cost --rebuild` recovers it).
 */
export async function writeStepMetas(
  runLog: RunLog,
  ref: TaskRef,
  folder: string,
  metas: StepMeta[],
  spend?: SpendHook,
): Promise<void> {
  if (metas.length === 0) return;
  const existing = await runLog.list(ref, `${folder}/`);
  let next = 1;
  for (const path of existing) {
    const match = /\/meta\.attempt-(\d+)\.json$/.exec(path);
    if (match) next = Math.max(next, Number(match[1]) + 1);
  }
  const finalPath = `${folder}/meta.json`;
  const previous = await runLog.readJson(ref, finalPath);
  if (previous !== undefined) {
    // An earlier run of this step (for example plan version 1): keep it under a new name.
    await runLog.writeJson(ref, `${folder}/meta.attempt-${next}.json`, previous, "internal");
    next += 1;
  }
  for (const meta of metas.slice(0, -1)) {
    await runLog.writeJson(ref, `${folder}/meta.attempt-${next}.json`, meta, "internal");
    next += 1;
  }
  await runLog.writeJson(ref, finalPath, metas.at(-1), "internal");
  if (!spend) return;
  try {
    await spend.ledger.record(metas.map(toSpendEntry));
  } catch (error) {
    await spend.onError(error instanceof Error ? error.message : String(error));
  }
}

/** Short text for a note: first errors, bounded length. */
export function summarize(errors: string[], max = 600): string {
  const text = errors.join("; ");
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}
