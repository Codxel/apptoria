import { existsSync, readdirSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  FsRunLog,
  isInside,
  makeScrubber,
  PruneRefusedError,
  pruneTaskRows,
  SqliteCostLedger,
  SqliteRunnerRegistry,
  SqliteTaskStore,
  verifyBackup,
} from "@apptoria/adapters";
import {
  formatTaskId,
  loadRuntimeEnv,
  parseTaskId,
  type RuntimeEnv,
  TASK_ID_PATTERN,
  type TaskRecord,
  TERMINAL_STATES,
} from "@apptoria/core";
import { backfillSpend } from "@apptoria/orchestrator";
import { takeBackup } from "./backup-command.js";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { isRunnerDead, runnerPaths } from "./runner-process.js";
import { EXIT, parse, UsageError } from "./task-command.js";

const USAGE = "apptoria prune <T-first> <T-last> [--yes]";

const usd = (n: number) => `$${n.toFixed(2)}`;

/**
 * The files of the tasks inside the factory folder: the run folders, the runner's task logs
 * (with their rotated copies), and the worktree folders left in `<home>/worktrees` (the task's
 * own and its preview snapshots, `T-NNNN-Pn`). Only paths inside `env.home` are returned.
 */
export function taskFiles(env: RuntimeEnv, taskIds: readonly string[]): string[] {
  const ids = new Set(taskIds);
  const ownsName = (name: string) => {
    if (ids.has(name)) return true;
    const dash = name.indexOf("-", 2);
    return dash > 0 && ids.has(name.slice(0, dash));
  };
  const paths: string[] = [];
  for (const id of taskIds) {
    paths.push(join(env.runsDir, id));
  }
  const logs = runnerPaths(env).tasksDir;
  if (existsSync(logs)) {
    for (const name of readdirSync(logs)) {
      const match = /^(T-\d{4,})\.log(\.\d+)?$/.exec(name);
      if (match?.[1] && ids.has(match[1])) paths.push(join(logs, name));
    }
  }
  const tenantDir = join(env.worktreesDir, env.tenantId);
  if (existsSync(tenantDir)) {
    for (const project of readdirSync(tenantDir, { withFileTypes: true })) {
      if (!project.isDirectory()) continue;
      const projectDir = join(tenantDir, project.name);
      for (const name of readdirSync(projectDir)) {
        if (ownsName(name)) paths.push(join(projectDir, name));
      }
    }
  }
  return paths.filter(
    (p) => existsSync(p) && isInside(p, env.home) && resolve(p) !== resolve(env.home),
  );
}

/** Rows that `prune` lists: the task and its recorded spend. */
type Listed = { record: TaskRecord; spend: number };

/**
 * `apptoria prune <T-first> <T-last> [--yes]`: removes the records of finished tasks in an
 * inclusive id range. Without `--yes` it only lists them. With it: a backup first (nothing is
 * removed when it fails), then every row of the tasks in one transaction, then their files in
 * the factory folder. Product repositories and their branches are never touched, and task ids
 * are never handed out again.
 */
export async function pruneCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, { yes: { type: "boolean" } });
  const [first, last] = positionals;
  if (positionals.length !== 2 || first === undefined || last === undefined) {
    throw new UsageError(`Usage: ${USAGE}`);
  }
  for (const id of [first, last]) {
    if (!TASK_ID_PATTERN.test(id)) throw new UsageError(`Invalid task id ${id} (expected T-NNNN)`);
  }
  const from = parseTaskId(first);
  const to = parseTaskId(last);
  if (from > to) throw new UsageError(`${first} comes after ${last}: give the lower id first`);
  const range = `${formatTaskId(from)} to ${formatTaskId(to)}`;
  const prefix = commandPrefix(io.env);
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);

  const store = new SqliteTaskStore({ path: env.dbPath });
  const ledger = new SqliteCostLedger({ path: env.dbPath });
  const runners = new SqliteRunnerRegistry({ path: env.dbPath });
  let listed: Listed[];
  let runnerLive: boolean;
  let held: Set<string>;
  try {
    // As in `apptoria cost`: the first look at the ledger reads the run folders once, so tasks
    // from before the ledger show their spend too.
    if (!(await ledger.backfilled(env.tenantId))) {
      await backfillSpend(
        { store, runLog: new FsRunLog({ runsDir: env.runsDir }), ledger },
        env.tenantId,
      );
      await ledger.markBackfilled(env.tenantId);
    }
    const records = (await store.list(env.tenantId))
      .filter((r) => {
        const n = parseTaskId(r.task.id);
        return n >= from && n <= to;
      })
      .sort((a, b) => parseTaskId(a.task.id) - parseTaskId(b.task.id));
    listed = [];
    for (const record of records) {
      const spend = await ledger.total({ tenantId: env.tenantId, taskId: record.task.id });
      listed.push({ record, spend });
    }
    runnerLive = (await runners.live(env.tenantId, isRunnerDead)) !== undefined;
    held = new Set((await store.liveLeases(env.tenantId)).map((l) => l.taskId));
  } finally {
    await store.close();
    await ledger.close();
    await runners.close();
  }

  if (listed.length === 0) {
    io.out(`No tasks from ${range}. Nothing to remove.`);
    return EXIT.ok;
  }
  const spendUsd = listed.reduce((sum, l) => sum + l.spend, 0);
  io.out(`Tasks from ${range} (${listed.length}), spend ${usd(spendUsd)}:`);
  for (const { record, spend } of listed) {
    io.out(
      `  ${record.task.id}  ${record.state.padEnd(16)}  ${usd(spend).padStart(8)}  ${record.task.title}`,
    );
  }

  const open = listed.filter((l) => !TERMINAL_STATES.has(l.record.state));
  const busy = listed.filter((l) => held.has(l.record.task.id));
  if (runnerLive || open.length > 0 || busy.length > 0) {
    io.err("Refused: nothing was removed.");
    if (runnerLive) io.err(`  The runner is running. Stop it first: ${prefix} runner stop`);
    for (const { record } of open) {
      io.err(
        `  ${record.task.id} is ${record.state}, not done or cancelled. Cancel it first: ${prefix} cancel ${record.task.id}`,
      );
    }
    for (const { record } of busy) {
      if (open.some((o) => o.record.task.id === record.task.id)) continue;
      io.err(`  ${record.task.id} is held by a running process. Check: ${prefix} runner status`);
    }
    return EXIT.blocked;
  }

  if (!values.yes) {
    io.out(
      `Nothing was removed. To remove these records, after a backup: ${prefix} prune ${first} ${last} --yes`,
    );
    return EXIT.ok;
  }

  io.out("Taking a backup first.");
  let backup: Awaited<ReturnType<typeof takeBackup>>;
  try {
    backup = await takeBackup(env, io, { trigger: "manual", noMirror: false });
  } catch (error) {
    io.err(makeScrubber(io.env)(`Backup failed: ${(error as Error).message}`));
    backup = { code: EXIT.error };
  }
  if (backup.code === EXIT.error || backup.dir === undefined) {
    io.err("The backup failed, so nothing was removed.");
    return EXIT.error;
  }
  const check = await verifyBackup(backup.dir);
  if (!check.ok) {
    io.err(`The backup did not verify, so nothing was removed: ${check.problems.join("; ")}`);
    return EXIT.error;
  }
  io.out(`Backup verified: ${backup.dir}`);

  const ids = listed.map((l) => l.record.task.id);
  let result: ReturnType<typeof pruneTaskRows>;
  try {
    result = pruneTaskRows({ path: env.dbPath, tenantId: env.tenantId, taskIds: ids });
  } catch (error) {
    if (error instanceof PruneRefusedError) {
      io.err(error.message);
      return EXIT.blocked;
    }
    throw error;
  }

  const counts = Object.entries(result.rows)
    .filter(([, n]) => n > 0)
    .map(([table, n]) => `${table} ${n}`)
    .join(", ");
  io.out(`Removed ${ids.length} task(s) from the database: ${counts}.`);
  io.out(
    `Spend history removed: ${usd(result.spendUsd)}. The totals of ${prefix} cost no longer include it; the backup keeps it.`,
  );

  const files = taskFiles(env, ids);
  const left: string[] = [];
  let worktrees = 0;
  for (const path of files) {
    try {
      await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (isInside(path, env.worktreesDir)) worktrees++;
    } catch (error) {
      left.push(`${path}: ${(error as Error).message}`);
    }
  }
  io.out(`Removed ${files.length - left.length} folder(s) and file(s) in ${env.home}.`);
  if (worktrees > 0) {
    io.out(
      `  ${worktrees} of them were leftover worktrees; a product repository may still list them, and git -C <repo> worktree prune clears that.`,
    );
  }
  io.out("Product repositories and their branches were not touched.");
  io.out(`Task ids are not reused: the next task is ${formatTaskId(result.lastSequence + 1)}.`);
  if (left.length > 0) {
    io.err("Could not remove (close what uses them, then delete them by hand):");
    for (const line of left) io.err(`  ${line}`);
    return EXIT.blocked;
  }
  return EXIT.ok;
}
