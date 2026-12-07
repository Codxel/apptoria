import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  localLiveness,
  rotateIfLarge,
  SqliteRunnerRegistry,
  spawnDetached,
  tailLines,
} from "@apptoria/adapters";
import { type RunnerInfo, type RuntimeEnv, runnerIsDead } from "@apptoria/core";
import type { Io } from "./io.js";

export const VERSION = "0.1.0";

/** The CLI entry the daemon and the workers run. */
export function cliEntry(factoryRoot: string): string {
  return join(factoryRoot, "packages", "cli", "dist", "main.js");
}

/**
 * The build a process runs (design 5.7): the version plus the time `dist/main.js` was written,
 * read when the process starts. A daemon whose build differs from the CLI's is out of date.
 */
export function buildId(factoryRoot: string): string {
  try {
    return `${VERSION}+${Math.floor(statSync(cliEntry(factoryRoot)).mtimeMs)}`;
  } catch {
    return `${VERSION}+unbuilt`;
  }
}

/** Where the runner keeps its files, all under `<home>/runner` (design section 2). */
export function runnerPaths(env: Pick<RuntimeEnv, "runnerDir">) {
  return {
    dir: env.runnerDir,
    info: join(env.runnerDir, "runner.json"),
    log: join(env.runnerDir, "runner.log"),
    notices: join(env.runnerDir, "notices.jsonl"),
    tasksDir: join(env.runnerDir, "tasks"),
    taskLog: (taskId: string) => join(env.runnerDir, "tasks", `${taskId}.log`),
  };
}

/**
 * The real environment, without the values the CLI read from `.env` (decision 0017): the
 * daemon and every worker load `.env` themselves, so a rotated key takes effect on the next
 * worker and no secret is passed down.
 */
export function realEnv(io: Io): Record<string, string | undefined> {
  const fromFile = io.envFromFile ?? new Set<string>();
  return Object.fromEntries(Object.entries(io.env).filter(([key]) => !fromFile.has(key)));
}

/**
 * The daemon's environment: the real one, with every path setting made absolute, since the
 * daemon runs in the factory folder and the Operator may have typed relative paths.
 */
export function daemonEnv(io: Io, env: RuntimeEnv): Record<string, string | undefined> {
  const out = realEnv(io);
  const set = (key: string, value: string | undefined) => {
    if (out[key]?.trim() && value !== undefined) out[key] = value;
  };
  set("APPTORIA_HOME", env.home);
  set("APPTORIA_DB_PATH", env.dbPath);
  set("APPTORIA_PROJECTS_DIR", env.projectsDir);
  set("APPTORIA_CONFIG", env.configPath);
  set("APPTORIA_BRAIN_DIR", env.factoryBrainDir);
  set("APPTORIA_FAKE_SCRIPT", env.fakeScriptPath);
  set("APPTORIA_BACKUP_DIR", env.backupTargetDir);
  return out;
}

/** The dead-runner rule on this machine, now. */
export function isRunnerDead(runner: RunnerInfo): boolean {
  return runnerIsDead(runner, localLiveness(new Date()));
}

export async function liveRunner(env: RuntimeEnv): Promise<RunnerInfo | undefined> {
  const registry = new SqliteRunnerRegistry({ path: env.dbPath });
  try {
    return await registry.live(env.tenantId, isRunnerDead);
  } finally {
    await registry.close();
  }
}

const START_WAIT_MS = 10_000;
const POLL_MS = 200;

export type StartResult =
  | { status: "started"; runner: RunnerInfo }
  | { status: "running"; runner: RunnerInfo }
  | { status: "failed"; logTail: string[] };

/**
 * `runner start` (design 5.7): if no live runner exists, rotate the log, start the daemon
 * detached and hidden, and wait up to 10 seconds for it to register.
 */
export async function startDaemon(
  io: Io,
  env: RuntimeEnv,
  options: { slots?: number; waitMs?: number } = {},
): Promise<StartResult> {
  const live = await liveRunner(env);
  if (live) return { status: "running", runner: live };
  const paths = runnerPaths(env);
  mkdirSync(paths.dir, { recursive: true });
  rotateIfLarge(paths.log);
  const args = [
    ...process.execArgv,
    cliEntry(io.factoryRoot),
    "runner",
    "start",
    "--foreground",
    ...(options.slots !== undefined ? ["--slots", String(options.slots)] : []),
  ];
  const child = spawnDetached({
    command: process.execPath,
    args,
    cwd: io.factoryRoot,
    env: daemonEnv(io, env),
    logFile: paths.log,
  });
  let exited = false;
  void child.exited.then(() => {
    exited = true;
  });
  const deadline = Date.now() + (options.waitMs ?? START_WAIT_MS);
  while (Date.now() < deadline) {
    const runner = await liveRunner(env);
    // Another start may have won the race; either way a runner is live.
    if (runner) return { status: runner.pid === child.pid ? "started" : "running", runner };
    if (exited) break;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  const runner = await liveRunner(env);
  if (runner) return { status: "started", runner };
  return { status: "failed", logTail: await tailLines(paths.log, 20) };
}
