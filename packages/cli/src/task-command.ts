import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import { localLiveness } from "@apptoria/adapters";
import {
  budgetSourceText,
  type FactoryConfig,
  type Language,
  leaseIsDead,
  loadRuntimeEnv,
  NON_RETRYABLE,
  PREVIEW_MODES,
  type PreviewConfig,
  PreviewConfigSchema,
  type RiskLevel,
  RunStateSchema,
  type RuntimeEnv,
  resolveTaskBudget,
  TASK_ID_PATTERN,
  type TaskKind,
  type TaskPriority,
  TaskPrioritySchema,
  type TaskRecord,
} from "@apptoria/core";
import {
  ReduceScopeRefusedError,
  type ReduceScopeResult,
  TaskLockedError,
} from "@apptoria/orchestrator";
import { waitingForTaskLine, waitingRows } from "./brain-command.js";
import { type Composed, compose } from "./compose.js";
import { commandPrefix, nextStepHints, readRiskMark } from "./hints.js";
import type { Io } from "./io.js";
import { continueRun } from "./lease.js";
import { loadFactoryConfig } from "./load-config.js";
import { readTextFile } from "./read-text-file.js";

/** Usage or input problem: exit code 1 with a message, no stack trace. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

export const EXIT = { ok: 0, error: 1, blocked: 2, cancelled: 3, notRunning: 4 } as const;

const KINDS = ["feature", "bugfix", "chore", "new_project"] as const;
const PRIORITIES = TaskPrioritySchema.options;

/** Exit code for the state a command left the task in (design section 2). */
export function exitCodeFor(record: TaskRecord): number {
  if (record.state === "blocked") return EXIT.blocked;
  if (record.state === "cancelled") return EXIT.cancelled;
  return EXIT.ok;
}

/** `--foreground` and `--queue`: who continues the run (design 6.2). */
export type RunMode = { foreground?: boolean; queue?: boolean };

/** The `--foreground` flag shared by `resume`, `answer`, and `plan`. */
export const FOREGROUND_OPTION = { foreground: { type: "boolean" } } as const;

/**
 * Continues the run by the rule of design 6.2 (`continueRun`) and reports where the task ended.
 * Exit 0 when it was handed to the runner, 1 when another process holds the task.
 */
export async function continueAndReport(
  app: Composed,
  io: Io,
  tenantId: string,
  taskId: string,
  mode: RunMode = {},
): Promise<number> {
  const result = await continueRun(
    app,
    io,
    { tenantId, taskId },
    { ...mode, slots: app.config.limits.maxConcurrentTasks },
  );
  if (result.status === "refused") return EXIT.error;
  if (result.status === "queued") return EXIT.ok;
  const risk =
    result.record.state === "human_review"
      ? await readRiskMark(app.runLog, { tenantId, taskId })
      : undefined;
  return report(result.record, io, risk?.level);
}

/** Local `YYYY-MM-DD HH:MM`. */
function localDateTime(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function report(record: TaskRecord, io: Io, risk?: RiskLevel): number {
  const { task, state, note } = record;
  io.out(`${task.id} is ${state}${note ? `: ${note}` : ""}`);
  const prefix = commandPrefix(io.env);
  if (record.notBefore && Date.parse(record.notBefore) > Date.now()) {
    // Parked by the daily spend cap (design section 8): not blocked, it waits for midnight.
    io.out(
      `It waits until ${localDateTime(record.notBefore)}${record.waitReason ? `: ${record.waitReason}` : ""}.`,
    );
    io.out(
      `Run: ${prefix} resume ${task.id} after that, or raise limits.dailyBudgetUsd (or APPTORIA_DAILY_BUDGET_USD) and resume now.`,
    );
  }
  for (const line of nextStepHints(record, prefix, risk)) io.out(line);
  return exitCodeFor(record);
}

/** Folder name to project id: lower case letters, digits, dots, dashes, underscores. */
export function slugifyProjectId(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[-.]+|-+$/g, "");
  return slug || "project";
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) =>
    process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
  return norm(a) === norm(b);
}

export function parse<T extends ParseArgsOptionsConfig>(argv: string[], options: T) {
  try {
    return parseArgs({ args: argv, allowPositionals: true, strict: true, options });
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

export async function setup(
  io: Io,
  interactive: boolean,
): Promise<{ env: RuntimeEnv; config: FactoryConfig; app: Composed }> {
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const config = await loadFactoryConfig(env.configPath);
  return { env, config, app: compose(env, config, io, { interactive }) };
}

export function isInteractive(io: Io, noInput: boolean | undefined): boolean {
  return !noInput && Boolean(io.isTTY ?? false);
}

/**
 * `--previews <mode> [--every <n>]` (milestone 6 design 11.2): `--every` is required with
 * `every_n_tasks` and refused otherwise. Undefined without `--previews`.
 */
export function previewsFlag(mode: unknown, every: unknown): PreviewConfig | undefined {
  if (mode === undefined) {
    if (every !== undefined) throw new UsageError("--every goes with --previews every_n_tasks");
    return undefined;
  }
  if (!(PREVIEW_MODES as readonly string[]).includes(String(mode))) {
    throw new UsageError(`--previews must be one of ${PREVIEW_MODES.join(", ")}`);
  }
  if (mode !== "every_n_tasks") {
    if (every !== undefined) throw new UsageError("--every goes with --previews every_n_tasks");
    return PreviewConfigSchema.parse({ mode });
  }
  const n = Number(every);
  if (every === undefined || !Number.isInteger(n) || n < 1) {
    throw new UsageError("--previews every_n_tasks needs --every <n>, a whole number of 1 or more");
  }
  return { mode: "every_n_tasks", n };
}

/**
 * `apptoria task "<text>" --repo <path> [--kind] [--lang] [--project] [--budget] [--no-input]
 * [--queue | --foreground] [--priority low|normal|urgent] [--no-auto-merge]
 * [--previews <mode> [--every <n>]]`
 */
export async function taskCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    repo: { type: "string" },
    kind: { type: "string" },
    lang: { type: "string" },
    project: { type: "string" },
    budget: { type: "string" },
    "no-input": { type: "boolean" },
    queue: { type: "boolean" },
    foreground: { type: "boolean" },
    priority: { type: "string" },
    "no-auto-merge": { type: "boolean" },
    previews: { type: "string" },
    every: { type: "string" },
  });
  const previews = previewsFlag(values.previews, values.every);
  if (values.queue && values.foreground) {
    throw new UsageError("Use --queue or --foreground, not both");
  }
  let priority: TaskPriority | undefined;
  if (values.priority !== undefined) {
    if (!(PRIORITIES as readonly string[]).includes(String(values.priority))) {
      throw new UsageError(`--priority must be one of ${PRIORITIES.join(", ")}`);
    }
    priority = values.priority as TaskPriority;
  }
  const text = positionals.join(" ").trim();
  if (!text) throw new UsageError('Missing the task text: apptoria task "<text>" --repo <path>');
  if (typeof values.repo !== "string" || !values.repo.trim()) {
    throw new UsageError("Missing --repo <path to the product's git repository>");
  }
  let kind: TaskKind | undefined;
  if (values.kind !== undefined) {
    if (values.kind === "brain") {
      throw new UsageError(
        "--kind brain is not supported: edit the product's brain/ folder by hand and commit it",
      );
    }
    if (!(KINDS as readonly string[]).includes(String(values.kind))) {
      throw new UsageError(`--kind must be one of ${KINDS.join(", ")}`);
    }
    kind = values.kind as TaskKind;
  }
  let language: Language | undefined;
  if (values.lang !== undefined) {
    if (values.lang !== "es" && values.lang !== "en")
      throw new UsageError("--lang must be es or en");
    language = values.lang;
  }
  let budgetUsd: number | undefined;
  if (values.budget !== undefined) {
    budgetUsd = Number(values.budget);
    if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) {
      throw new UsageError("--budget must be a positive number of USD");
    }
  }
  const repo = resolve(String(values.repo));
  if (!existsSync(repo)) throw new UsageError(`--repo ${repo} does not exist`);
  const projectId =
    typeof values.project === "string" ? values.project : slugifyProjectId(basename(repo));
  if (!/^[A-Za-z0-9._-]+$/.test(projectId) || projectId === "." || projectId === "..") {
    throw new UsageError(`Invalid project id ${JSON.stringify(projectId)}`);
  }

  const { env, app } = await setup(
    io,
    isInteractive(io, values["no-input"] as boolean | undefined),
  );
  try {
    try {
      await app.host.inspect({ tenantId: env.tenantId, projectId, location: repo, createdAt: "" });
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    const existing = await app.projects.get({ tenantId: env.tenantId, projectId });
    if (existing && !samePath(existing.location, repo)) {
      throw new UsageError(
        `Project id "${projectId}" is already registered to ${existing.location}. Pass --project <id> to use another id.`,
      );
    }
    const project = await app.projects.upsert({
      tenantId: env.tenantId,
      projectId,
      location: repo,
    });
    const created = await app.orchestrator.createTask({
      text,
      project,
      ...(kind ? { kind } : {}),
      ...(language ? { language } : {}),
      ...(budgetUsd !== undefined ? { budgetUsd } : {}),
      ...(priority ? { priority } : {}),
      ...(values["no-auto-merge"] ? { autoMerge: false } : {}),
      ...(previews ? { previews } : {}),
    });
    const t = created.task;
    const urgency = t.priority === "normal" ? "" : `, priority ${t.priority}`;
    const manualMerge = values["no-auto-merge"] ? ", no automatic merge" : "";
    // Milestone 8 item 35: the mode is always printed.
    const previewMode = `, previews: ${t.previews.mode}${t.previews.mode === "every_n_tasks" ? ` every ${t.previews.n}` : ""}`;
    io.out(
      `Created ${t.id}: ${t.title} (${t.kind}, ${t.language}, project ${project.projectId}, budget $${t.budgetUsd}${urgency}${manualMerge}${previewMode})`,
    );
    // Milestone 8 item 23: the budget and where it came from.
    const budget = resolveTaskBudget(app.config, t.kind, budgetUsd);
    io.out(`Budget: $${t.budgetUsd.toFixed(2)} (${budgetSourceText(t.kind, budget.source)})`);
    const waitingLine = waitingForTaskLine(
      await waitingRows(env, project.projectId),
      project.projectId,
      commandPrefix(io.env),
    );
    if (waitingLine) io.out(waitingLine);
    return await continueAndReport(app, io, env.tenantId, t.id, {
      queue: Boolean(values.queue),
      foreground: Boolean(values.foreground),
    });
  } finally {
    await app.close();
  }
}

export async function askLine(io: Io, prompt: string): Promise<string | undefined> {
  const rl = createInterface({ input: io.stdin ?? process.stdin, terminal: false });
  try {
    (io.stdout ?? process.stdout).write(prompt);
    const next = await rl[Symbol.asyncIterator]().next();
    return next.done ? undefined : String(next.value).trim();
  } finally {
    rl.close();
  }
}

export function requireTaskId(positionals: string[], usage: string): string {
  const id = positionals[0];
  if (!id) throw new UsageError(`Missing the task id: ${usage}`);
  if (!TASK_ID_PATTERN.test(id)) throw new UsageError(`Invalid task id ${id} (expected T-NNNN)`);
  return id;
}

/**
 * True when the task was blocked at least twice by the same failure that no retry can fix
 * (milestone 2 design 5.4): a plain resume would spend money on a known result.
 */
async function retryCannotHelp(app: Composed, tenantId: string, taskId: string) {
  const raw = await app.runLog.readJson({ tenantId, taskId }, "run.json");
  const parsed = RunStateSchema.safeParse(raw);
  const last = parsed.success ? parsed.data.lastFailure : undefined;
  return last !== undefined && last.count >= 2 && NON_RETRYABLE.has(last.cause);
}

/** Instructions from `--instructions` or `--instructions-file` (never both). */
async function instructionsFrom(values: {
  instructions?: string | boolean | undefined;
  "instructions-file"?: string | boolean | undefined;
}): Promise<string | undefined> {
  const file = values["instructions-file"];
  if (typeof file !== "string") {
    return typeof values.instructions === "string" ? values.instructions.trim() : undefined;
  }
  if (values.instructions !== undefined) {
    throw new UsageError("Use --instructions or --instructions-file, not both");
  }
  const text = (await readUserFile(file)).trim();
  if (!text) throw new UsageError(`--instructions-file ${file} is empty`);
  return text;
}

/** A file named on the command line, decoded by `readTextFile`; problems are usage errors. */
export async function readUserFile(path: string): Promise<string> {
  try {
    return await readTextFile(resolve(path));
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

/** The lines `resume --reduce-scope` prints for a reduced plan (decision 0030). */
export function reducedPlanLines(id: string, result: ReduceScopeResult): string[] {
  const lines = [
    `Reduced the plan of ${id}: v${result.fromVersion} to v${result.planVersion}. No new plan approval is needed: it only makes the plan you approved smaller.`,
  ];
  if (result.built.length > 0) {
    lines.push(`Built and kept: ${result.built.map((b) => `${b.id} ${b.title}`).join("; ")}`);
  }
  for (const d of result.dropped) lines.push(`Dropped: ${d.id} ${d.title}`);
  for (const s of result.shrunk) {
    const parts = [
      ...(s.removedCriteria.length > 0
        ? [`criteria left out: ${s.removedCriteria.join(", ")}`]
        : []),
      ...(s.narrowedCriteria.length > 0 ? [`narrowed: ${s.narrowedCriteria.join(", ")}`] : []),
    ];
    lines.push(`Shrunk: ${s.id} ${s.title} (${parts.join("; ")})`);
  }
  if (result.droppedCriteria.length > 0) {
    lines.push(`Acceptance criteria left out: ${result.droppedCriteria.join(", ")}`);
  }
  if (result.toReview) lines.push("Every part left is built: the task goes on to review.");
  return lines;
}

/**
 * `apptoria resume T-NNNN [--instructions "<text>" | --instructions-file <path>] [--force]
 * [--no-input] [--foreground] [--add-budget <usd>] [--reduce-scope "<text>"]`; a blocked task
 * without instructions is retried, unless the same non-retryable failure blocked it twice.
 * `--add-budget` raises the task budget first (design section 8). `--reduce-scope` then makes
 * the approved plan smaller (decision 0030) before the task resumes; when it is refused the task
 * stays as it was and nothing resumes.
 */
export async function resumeCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    instructions: { type: "string" },
    "instructions-file": { type: "string" },
    force: { type: "boolean" },
    "no-input": { type: "boolean" },
    ...FOREGROUND_OPTION,
    "add-budget": { type: "string" },
    "reduce-scope": { type: "string" },
  });
  const reduceText =
    typeof values["reduce-scope"] === "string" ? values["reduce-scope"].trim() : undefined;
  if (reduceText !== undefined && reduceText === "") {
    throw new UsageError(
      '--reduce-scope needs the text of what to leave out: --reduce-scope "<text>"',
    );
  }
  let addUsd: number | undefined;
  if (values["add-budget"] !== undefined) {
    addUsd = Number(values["add-budget"]);
    if (!Number.isFinite(addUsd) || addUsd <= 0) {
      throw new UsageError("--add-budget must be a positive number of USD");
    }
  }
  const id = requireTaskId(
    positionals,
    'apptoria resume T-NNNN [--instructions "<text>" | --instructions-file <path>] [--force] [--add-budget <usd>] [--reduce-scope "<text>"]',
  );
  const given = await instructionsFrom(values);
  const interactive = isInteractive(io, values["no-input"] as boolean | undefined);
  const { env, app } = await setup(io, interactive);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    if (record.state === "done" || record.state === "cancelled") return report(record, io);
    if (addUsd !== undefined) {
      const before = record.task.budgetUsd;
      const raised = await app.orchestrator.addBudget(env.tenantId, id, addUsd, env.operator);
      io.out(
        `Raised the budget of ${id} by $${addUsd.toFixed(2)}: $${before.toFixed(2)} to $${raised.task.budgetUsd.toFixed(2)}.`,
      );
    }
    if (reduceText !== undefined) {
      if (record.state !== "blocked") {
        throw new UsageError(
          `${id} is ${record.state}; --reduce-scope works on a stopped (blocked) task with an approved plan`,
        );
      }
      try {
        const reduced = await app.orchestrator.reduceScope(env.tenantId, id, {
          text: reduceText,
          by: env.operator,
        });
        for (const line of reducedPlanLines(id, reduced)) io.out(line);
      } catch (error) {
        if (!(error instanceof ReduceScopeRefusedError)) throw error;
        io.err(error.message);
        if (addUsd !== undefined) io.err("The added budget stays on the task.");
        io.err(
          `${id} is still blocked. Resume it as planned: ${commandPrefix(io.env)} resume ${id}`,
        );
        return EXIT.error;
      }
    }
    if (record.state === "awaiting_turn") {
      // Milestone 7 design 9.2: a waiting task moves only when its turn comes or is skipped; the
      // one repair is a claim that already holds its files (a crash before the move, section 11).
      if (!(await app.orchestrator.finishTurn(env.tenantId, id))) {
        const blockers = await app.claims.blockers({ tenantId: env.tenantId, taskId: id });
        const ahead = blockers[0] ? ` behind ${blockers[0].taskId}` : "";
        const prefix = commandPrefix(io.env);
        io.out(`${id} waits for its turn${ahead}. Skip the turn: ${prefix} turn ${id} --skip`);
        return EXIT.blocked;
      }
      io.out(`${id}: its turn had come; it moves on now.`);
    }
    if (record.state === "blocked") {
      let instructions = given;
      if (
        !instructions &&
        !values.force &&
        reduceText === undefined &&
        (await retryCannotHelp(app, env.tenantId, id))
      ) {
        io.out(`${id} is blocked: ${record.note ?? "no reason recorded"}`);
        io.out(
          `Retrying will not change this. Fix the cause, then run: ${commandPrefix(io.env)} resume ${id} --force`,
        );
        return EXIT.blocked;
      }
      if (!instructions && interactive && reduceText === undefined) {
        io.out(`${id} stopped earlier with this error: ${record.note ?? "no reason recorded"}`);
        io.out("If you fixed the cause (for example, updated the factory), press Enter to retry.");
        io.out("Or type extra instructions for the agents, then press Enter.");
        instructions = await askLine(io, "Instructions (Enter to retry): ");
      }
      // No instructions means a plain retry of the step that failed.
      if (!instructions) io.out(reduceText === undefined ? `Retrying ${id}.` : `Resuming ${id}.`);
      await app.orchestrator.unblock(env.tenantId, id, instructions || undefined);
    }
    return await continueAndReport(app, io, env.tenantId, id, {
      foreground: Boolean(values.foreground),
    });
  } finally {
    await app.close();
  }
}

/** How long `cancel` waits for a running worker to stop (design 6.2). */
export const CANCEL_WAIT_MS = 30_000;
const CANCEL_POLL_MS = 250;

/**
 * Asks the holder of a live lease on the task to stop at once and waits for the lease to end.
 * False when it is still live after `waitMs`. Dead holders are reaped while waiting.
 */
async function stopHolder(
  app: Composed,
  io: Io,
  tenantId: string,
  id: string,
  waitMs: number,
): Promise<boolean> {
  const held = () =>
    app.store.liveLeases(tenantId).then((leases) => leases.find((l) => l.taskId === id));
  const liveness = () => localLiveness();
  await app.store.reap(tenantId, (l) => l.taskId === id && leaseIsDead(l, liveness()));
  const lease = await held();
  if (!lease) return true;
  await app.store.request(tenantId, id, "kill");
  const where = lease.ownerKind === "runner" ? "in the runner" : "in another terminal";
  io.out(`${id} is running ${where}; asked it to stop.`);
  const deadline = Date.now() + waitMs;
  for (;;) {
    await app.store.reap(tenantId, (l) => l.taskId === id && leaseIsDead(l, liveness()));
    if (!(await held())) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_MS));
  }
}

/**
 * `apptoria cancel T-NNNN`. A task with a live lease is asked to stop at once (a kill request)
 * first; exit 1 when the worker did not stop within 30 seconds.
 */
export async function cancelCommand(
  argv: string[],
  io: Io,
  options: { waitMs?: number } = {},
): Promise<number> {
  const { positionals } = parse(argv, {});
  const id = requireTaskId(positionals, "apptoria cancel T-NNNN");
  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    if (record.state === "done" || record.state === "cancelled") {
      throw new UsageError(`${id} is already ${record.state}`);
    }
    const waitMs = options.waitMs ?? CANCEL_WAIT_MS;
    const deadline = Date.now() + waitMs;
    const notStopped = () => {
      io.err(
        `${id} did not stop within ${Math.ceil(waitMs / 1000)} seconds; nothing was cancelled. Check: ${commandPrefix(io.env)} runner status, then try again.`,
      );
      return EXIT.error;
    };
    if (!(await stopHolder(app, io, env.tenantId, id, waitMs))) return notStopped();
    // A worker releases its lease just before it is killed, so the task lock can stay held for
    // a moment longer.
    let started: string[] = [];
    for (;;) {
      try {
        ({ started } = await app.orchestrator.cancel(env.tenantId, id, env.operator));
        break;
      } catch (error) {
        if (!(error instanceof TaskLockedError)) throw error;
        if (Date.now() >= deadline) return notStopped();
        await new Promise((resolve) => setTimeout(resolve, CANCEL_POLL_MS));
      }
    }
    const after = await app.store.get(env.tenantId, id);
    report(after ?? record, io);
    // Milestone 7 design 9.2: the files are free; tasks that waited for them start.
    for (const taskId of started) io.out(`${taskId} starts: its turn came.`);
    // The Operator asked for the cancel and it worked, so it is a success (exit code 3 is for
    // a task or resume run that ends cancelled).
    return 0;
  } finally {
    await app.close();
  }
}
