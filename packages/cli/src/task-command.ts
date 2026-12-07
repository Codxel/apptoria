import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { type ParseArgsOptionsConfig, parseArgs } from "node:util";
import {
  type FactoryConfig,
  type Language,
  loadRuntimeEnv,
  NON_RETRYABLE,
  RunStateSchema,
  type RuntimeEnv,
  TASK_ID_PATTERN,
  type TaskKind,
  type TaskRecord,
} from "@apptoria/core";
import { type Composed, compose } from "./compose.js";
import { commandPrefix, nextStepHints } from "./hints.js";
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

/** Exit code for the state a command left the task in (design section 2). */
export function exitCodeFor(record: TaskRecord): number {
  if (record.state === "blocked") return EXIT.blocked;
  if (record.state === "cancelled") return EXIT.cancelled;
  return EXIT.ok;
}

/**
 * Continues the run by the rule of design 6.2 (`continueRun`) and reports where the task ended.
 * Exit 1 when another process holds the task.
 */
export async function continueAndReport(
  app: Composed,
  io: Io,
  tenantId: string,
  taskId: string,
): Promise<number> {
  const record = await continueRun(app, io, { tenantId, taskId });
  return record ? report(record, io) : EXIT.error;
}

export function report(record: TaskRecord, io: Io): number {
  const { task, state, note } = record;
  io.out(`${task.id} is ${state}${note ? `: ${note}` : ""}`);
  for (const line of nextStepHints(record, commandPrefix(io.env))) io.out(line);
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

/** `factory task "<text>" --repo <path> [--kind] [--lang] [--project] [--budget] [--no-input]` */
export async function taskCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    repo: { type: "string" },
    kind: { type: "string" },
    lang: { type: "string" },
    project: { type: "string" },
    budget: { type: "string" },
    "no-input": { type: "boolean" },
  });
  const text = positionals.join(" ").trim();
  if (!text) throw new UsageError('Missing the task text: factory task "<text>" --repo <path>');
  if (typeof values.repo !== "string" || !values.repo.trim()) {
    throw new UsageError("Missing --repo <path to the product's git repository>");
  }
  let kind: TaskKind | undefined;
  if (values.kind !== undefined) {
    if (values.kind === "brain") {
      throw new UsageError(
        "--kind brain is not supported yet: the brain writer arrives in milestone 5",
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
    });
    const t = created.task;
    io.out(
      `Created ${t.id}: ${t.title} (${t.kind}, ${t.language}, project ${project.projectId}, budget $${t.budgetUsd})`,
    );
    return await continueAndReport(app, io, env.tenantId, t.id);
  } finally {
    await app.close();
  }
}

async function askLine(io: Io, prompt: string): Promise<string | undefined> {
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

/**
 * `factory resume T-NNNN [--instructions "<text>" | --instructions-file <path>] [--force]
 * [--no-input]`; a blocked task without instructions is retried, unless the same
 * non-retryable failure blocked it twice.
 */
export async function resumeCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    instructions: { type: "string" },
    "instructions-file": { type: "string" },
    force: { type: "boolean" },
    "no-input": { type: "boolean" },
  });
  const id = requireTaskId(
    positionals,
    'factory resume T-NNNN [--instructions "<text>" | --instructions-file <path>] [--force]',
  );
  const given = await instructionsFrom(values);
  const interactive = isInteractive(io, values["no-input"] as boolean | undefined);
  const { env, app } = await setup(io, interactive);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    if (record.state === "done" || record.state === "cancelled") return report(record, io);
    if (record.state === "blocked") {
      let instructions = given;
      if (!instructions && !values.force && (await retryCannotHelp(app, env.tenantId, id))) {
        io.out(`${id} is blocked: ${record.note ?? "no reason recorded"}`);
        io.out(
          `Retrying will not change this. Fix the cause, then run: ${commandPrefix(io.env)} resume ${id} --force`,
        );
        return EXIT.blocked;
      }
      if (!instructions && interactive) {
        io.out(`${id} stopped earlier with this error: ${record.note ?? "no reason recorded"}`);
        io.out("If you fixed the cause (for example, updated the factory), press Enter to retry.");
        io.out("Or type extra instructions for the agents, then press Enter.");
        instructions = await askLine(io, "Instructions (Enter to retry): ");
      }
      // No instructions means a plain retry of the step that failed.
      if (!instructions) io.out(`Retrying ${id}.`);
      await app.orchestrator.unblock(env.tenantId, id, instructions || undefined);
    }
    return await continueAndReport(app, io, env.tenantId, id);
  } finally {
    await app.close();
  }
}

/** `factory cancel T-NNNN` */
export async function cancelCommand(argv: string[], io: Io): Promise<number> {
  const { positionals } = parse(argv, {});
  const id = requireTaskId(positionals, "factory cancel T-NNNN");
  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    if (record.state === "done" || record.state === "cancelled") {
      throw new UsageError(`${id} is already ${record.state}`);
    }
    await app.orchestrator.cancel(env.tenantId, id, env.operator);
    const after = await app.store.get(env.tenantId, id);
    report(after ?? record, io);
    // The Operator asked for the cancel and it worked, so it is a success (exit code 3 is for
    // a task or resume run that ends cancelled).
    return 0;
  } finally {
    await app.close();
  }
}
