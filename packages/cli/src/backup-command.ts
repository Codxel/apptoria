import { spawn } from "node:child_process";
import { isAbsolute, join, resolve } from "node:path";
import {
  BACKUP_DEFAULTS,
  BackupLockedError,
  backupSize,
  createBackup,
  FileNotifier,
  LocalGitProjectHost,
  listBackups,
  lockBackups,
  makeScrubber,
  mirrorBackup,
  newestComplete,
  pruneBackups,
  RestoreRefusedError,
  readManifest,
  restoreBackup,
  SqliteProjectRegistry,
  SqliteTaskStore,
  verifyBackup,
} from "@apptoria/adapters";
import { type FactoryConfig, loadRuntimeEnv, type Notifier, type RuntimeEnv } from "@apptoria/core";
import { HOUR_MS, type HousekeepingJob } from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { buildId, cliEntry, runnerPaths } from "./runner-process.js";
import { EXIT, parse, UsageError } from "./task-command.js";

const USAGE =
  "apptoria backup [--to <dir>] [--no-mirror] | backup --list | backup --verify <id> | backup restore <id|path> --into <empty folder> [--keep-locations]";

/** A backup is called old in `apptoria status` after this long (design 6.3). */
export const BACKUP_WARN_AGE_MS = 48 * HOUR_MS;

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local `YYYY-MM-DD HH:MM`. */
function localTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function size(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function envOf(io: Io): RuntimeEnv {
  return loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
}

/** The `backup` block with its defaults. A config that cannot load gives the defaults. */
async function backupSettings(
  env: RuntimeEnv,
): Promise<{ keep: number; keepOffMachine: number; intervalHours: number }> {
  let config: FactoryConfig | undefined;
  try {
    config = await loadFactoryConfig(env.configPath);
  } catch {
    config = undefined;
  }
  return {
    keep: config?.backup?.keep ?? BACKUP_DEFAULTS.keep,
    keepOffMachine: config?.backup?.keepOffMachine ?? BACKUP_DEFAULTS.keepOffMachine,
    intervalHours: config?.backup?.intervalHours ?? BACKUP_DEFAULTS.intervalHours,
  };
}

/** `apptoria backup` (design 9 and 6.1). */
export async function backupCommand(argv: string[], io: Io): Promise<number> {
  if (argv[0] === "restore") return restoreCommand(argv.slice(1), io);
  const { values, positionals } = parse(argv, {
    to: { type: "string" },
    "no-mirror": { type: "boolean" },
    list: { type: "boolean" },
    verify: { type: "string" },
    scheduled: { type: "boolean" },
  });
  if (positionals.length > 0) throw new UsageError(`Usage: ${USAGE}`);
  const env = envOf(io);
  if (values.list) return listCommand(env, io);
  if (values.verify !== undefined) return verifyCommand(env, values.verify, io);
  if (values.to !== undefined && values["no-mirror"]) {
    throw new UsageError("Use --to or --no-mirror, not both");
  }
  const { code } = await takeBackup(env, io, {
    trigger: values.scheduled ? "daily" : "manual",
    ...(values.to !== undefined ? { to: values.to } : {}),
    noMirror: Boolean(values["no-mirror"]),
  });
  return code;
}

/**
 * Takes one backup, prints its summary, applies retention, and copies it off the machine when a
 * target is set. `code` is the exit code of `apptoria backup`; `dir` is the local backup folder,
 * set whenever the database and the run folders were written (complete or partial).
 */
export async function takeBackup(
  env: RuntimeEnv,
  io: Io,
  options: { trigger: "manual" | "daily"; to?: string; noMirror: boolean },
): Promise<{ code: number; dir?: string }> {
  const settings = await backupSettings(env);
  const scrub = makeScrubber(io.env);
  const notifier: Notifier = new FileNotifier(runnerPaths(env).notices);
  let lock: Awaited<ReturnType<typeof lockBackups>>;
  try {
    lock = await lockBackups(env.backupsDir);
  } catch (error) {
    if (error instanceof BackupLockedError) {
      io.err(error.message);
      return { code: EXIT.error };
    }
    throw error;
  }
  try {
    const projects = new SqliteProjectRegistry({ path: env.dbPath });
    const store = new SqliteTaskStore({ path: env.dbPath });
    let list: Awaited<ReturnType<SqliteProjectRegistry["list"]>>;
    let liveTasks: string[];
    try {
      list = await projects.list(env.tenantId);
      liveTasks = (await store.liveLeases(env.tenantId)).map((l) => l.taskId);
    } finally {
      await projects.close();
      await store.close();
    }
    let result: Awaited<ReturnType<typeof createBackup>>;
    try {
      result = await createBackup({
        backupsDir: env.backupsDir,
        dbPath: env.dbPath,
        runsDir: env.runsDir,
        learnedDir: join(env.home, "learned"),
        tenantId: env.tenantId,
        build: buildId(io.factoryRoot),
        trigger: options.trigger,
        projects: list,
        host: new LocalGitProjectHost({ worktreesDir: env.worktreesDir }),
        liveTasks,
      });
    } catch (error) {
      const message = scrub(`Backup failed: ${(error as Error).message}`);
      io.err(message);
      await notifier.notify({ taskId: "backup", level: "warn", message }).catch(() => {});
      return { code: EXIT.error };
    }
    const { manifest } = result;
    const bundled = manifest.projects.filter((p) => p.status === "bundled").length;
    io.out(
      `Backup ${manifest.id} ${manifest.status}: database ${size(manifest.database.bytes)}, ${manifest.runs.files} run file(s), ${bundled} of ${manifest.projects.length} product(s) bundled.`,
    );
    io.out(`Folder: ${result.dir}`);
    for (const p of manifest.projects) {
      if (p.status === "bundled" && p.dirty) {
        io.out(`  ${p.projectId}: has uncommitted changes, which a backup does not hold`);
      } else if (p.status === "empty") {
        io.out(`  ${p.projectId}: no commits yet, nothing to bundle`);
      }
    }
    for (const problem of manifest.problems) io.out(`  Problem: ${scrub(problem)}`);
    if (manifest.liveTasks.length > 0) {
      io.out(`  Running during the backup: ${manifest.liveTasks.join(", ")}`);
    }
    let code: number = manifest.status === "complete" ? EXIT.ok : EXIT.blocked;
    if (manifest.status === "partial") {
      await notifier
        .notify({
          taskId: "backup",
          level: "warn",
          message: scrub(`Backup ${manifest.id} is partial: ${manifest.problems.join("; ")}`),
        })
        .catch(() => {});
    }
    const deleted = await pruneBackups(env.backupsDir, settings.keep);
    if (deleted.length > 0) io.out(`Removed old local backups: ${deleted.join(", ")}`);

    const target = options.noMirror
      ? undefined
      : options.to !== undefined
        ? resolve(options.to)
        : env.backupTargetDir;
    if (target !== undefined) {
      const mirrored = await mirrorBackup({
        dir: result.dir,
        target,
        home: env.home,
        keep: settings.keepOffMachine,
      });
      if (mirrored.status === "mirrored") {
        io.out(`Copied to ${mirrored.dir} and checked.`);
        if (mirrored.deleted.length > 0) {
          io.out(`Removed old backups there: ${mirrored.deleted.join(", ")}`);
        }
      } else {
        const message = scrub(
          `Backup ${manifest.id} is complete locally, but the off-machine copy failed: ${mirrored.reason}`,
        );
        io.err(message);
        await notifier.notify({ taskId: "backup", level: "warn", message }).catch(() => {});
        code = EXIT.blocked;
      }
    }
    return { code, dir: result.dir };
  } finally {
    await lock.release();
  }
}

async function listCommand(env: RuntimeEnv, io: Io): Promise<number> {
  const backups = await listBackups(env.backupsDir);
  if (backups.length === 0) {
    io.out(`No backups in ${env.backupsDir}. Take one with: ${commandPrefix(io.env)} backup`);
    return EXIT.ok;
  }
  io.out(`Backups in ${env.backupsDir}:`);
  for (const b of backups) {
    if (!b.manifest) {
      io.out(`  ${b.id}  (no readable manifest)`);
      continue;
    }
    const m = b.manifest;
    io.out(
      `  ${b.id}  ${localTime(m.finishedAt)}  ${m.status.padEnd(8)}  ${size(await backupSize(b.dir)).padStart(9)}  ${m.trigger}`,
    );
  }
  return EXIT.ok;
}

/** A backup named by id (in the local folder) or by a path to its folder. */
function resolveBackupDir(env: RuntimeEnv, io: Io, ref: string): string {
  if (/^\d{8}-\d{6}Z(-\d+)?$/.test(ref)) return resolve(env.backupsDir, ref);
  return isAbsolute(ref) ? ref : resolve(io.factoryRoot, ref);
}

async function verifyCommand(env: RuntimeEnv, ref: string, io: Io): Promise<number> {
  const dir = resolveBackupDir(env, io, ref);
  const result = await verifyBackup(dir);
  if (result.ok) {
    const manifest = await readManifest(dir);
    io.out(`Backup ${manifest?.id ?? ref} is intact (${manifest?.status ?? "unknown status"}).`);
    return EXIT.ok;
  }
  io.err(`Backup ${ref} failed verification:`);
  for (const problem of result.problems) io.err(`  ${problem}`);
  return EXIT.error;
}

async function restoreCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    into: { type: "string" },
    "keep-locations": { type: "boolean" },
  });
  const ref = positionals[0];
  if (positionals.length !== 1 || ref === undefined || values.into === undefined) {
    throw new UsageError(
      "Usage: apptoria backup restore <id|path> --into <empty folder> [--keep-locations]",
    );
  }
  const env = envOf(io);
  const dir = resolveBackupDir(env, io, ref);
  const into = isAbsolute(values.into) ? values.into : resolve(io.factoryRoot, values.into);
  let result: Awaited<ReturnType<typeof restoreBackup>>;
  try {
    result = await restoreBackup({
      dir,
      into,
      keepLocations: Boolean(values["keep-locations"]),
      restorer: new LocalGitProjectHost({ worktreesDir: env.worktreesDir }),
      forbidden: [env.home],
    });
  } catch (error) {
    if (error instanceof RestoreRefusedError) {
      io.err(error.message);
      return EXIT.error;
    }
    throw error;
  }
  const prefix = commandPrefix(io.env);
  io.out(`Restored backup ${result.manifest.id} into ${result.into}:`);
  io.out(`  factory.db and ${result.runFiles} run file(s)`);
  if (result.learnedFiles > 0) io.out(`  ${result.learnedFiles} learned file(s)`);
  for (const p of result.projects) {
    io.out(`  ${p.projectId}: ${p.restored ? p.location : `${p.note}; still ${p.location}`}`);
  }
  if (result.leasesEnded > 0 || result.runnersEnded > 0) {
    io.out(
      `  Ended ${result.leasesEnded} live lease(s) and ${result.runnersEnded} runner row(s) in the copy.`,
    );
  }
  io.out("Next:");
  io.out(`  1. Stop the runner: ${prefix} runner stop`);
  io.out(`  2. Point APPTORIA_HOME at ${result.into} (or swap the folders), and recreate .env`);
  io.out(`  3. Check it: ${prefix} status, then ${prefix} doctor`);
  io.out(`  4. Continue the tasks: ${prefix} runner start, or ${prefix} resume T-NNNN`);
  return EXIT.ok;
}

/** The `Last backup:` line of `apptoria status` (design 6.3). */
export async function lastBackupLine(env: RuntimeEnv, prefix: string, now: Date): Promise<string> {
  const latest = await newestComplete(env.backupsDir);
  if (!latest?.manifest) {
    return `Last backup: none yet. Take one with: ${prefix} backup (the runner takes one daily)`;
  }
  const at = latest.manifest.finishedAt;
  const line = `Last backup: ${localTime(at)} (complete)`;
  if (now.getTime() - Date.parse(at) > BACKUP_WARN_AGE_MS) {
    return `${line}. It is older than 48 hours: run ${prefix} backup, or start the runner`;
  }
  return line;
}

/** Runs `apptoria backup --scheduled` as a child process and returns its exit code and output. */
export function runScheduledBackup(input: {
  factoryRoot: string;
  env: Record<string, string | undefined>;
}): Promise<{ code: number; output: string }> {
  return new Promise((resolvePromise) => {
    const child = spawn(
      process.execPath,
      [...process.execArgv, cliEntry(input.factoryRoot), "backup", "--scheduled"],
      {
        cwd: input.factoryRoot,
        env: input.env,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let output = "";
    child.stdout.on("data", (chunk) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.on("error", (error) => resolvePromise({ code: -1, output: error.message }));
    child.on("close", (code) => resolvePromise({ code: code ?? -1, output }));
  });
}

/**
 * The daily backup job of the runner (design 5.8): due when the newest complete backup is older
 * than `intervalHours` (or there is none), and at most once an hour, so a failing backup is not
 * retried on every tick. It runs `apptoria backup --scheduled` as a child process; the result goes
 * to the runner log, and a failure or a partial backup is a `warn` notice (written by the command;
 * a crashed child by the job).
 */
export function dailyBackupJob(input: {
  backupsDir: string;
  intervalHours: number;
  run: () => Promise<{ code: number; output: string }>;
  notifier: Notifier;
  scrub?: (text: string) => string;
}): HousekeepingJob {
  const clean = input.scrub ?? ((text: string) => text);
  return {
    name: "daily backup",
    isDue: async (now, last) => {
      if (last !== undefined && now.getTime() - last.getTime() < HOUR_MS) return false;
      const newest = await newestComplete(input.backupsDir);
      if (!newest?.manifest) return true;
      return (
        now.getTime() - Date.parse(newest.manifest.finishedAt) >= input.intervalHours * HOUR_MS
      );
    },
    run: async () => {
      const { code, output } = await input.run();
      const lines = clean(output)
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0);
      const summary = lines.join(" | ") || `exit ${code}`;
      // The command writes its own notice for a failed, partial, or unmirrored backup; a crash
      // (any other exit) is noticed here.
      if (code !== EXIT.ok && code !== EXIT.error && code !== EXIT.blocked) {
        await input.notifier.notify({
          taskId: "backup",
          level: "warn",
          message: `The daily backup did not complete (exit ${code}): ${summary}`,
        });
      }
      return summary;
    },
  };
}
