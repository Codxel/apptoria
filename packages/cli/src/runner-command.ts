import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import {
  BACKUP_DEFAULTS,
  ChildProcessTaskRunner,
  CompositeNotifier,
  FileNotifier,
  follow,
  LocalPreviewHost,
  lastLine,
  localLiveness,
  makeScrubber,
  pruneTaskLogs,
  rotateInPlace,
  SqliteCostLedger,
  SqliteFileClaimStore,
  SqlitePreviewStore,
  SqliteRunnerRegistry,
  SqliteTaskStore,
  SystemClock,
  secretNeedles,
  tailLines,
  WindowsToastNotifier,
} from "@apptoria/adapters";
import {
  type Lease,
  loadRuntimeEnv,
  type Notifier,
  previewSettings,
  type RunnerInfo,
  type RuntimeEnv,
  type TaskRecord,
  TERMINAL_STATES,
} from "@apptoria/core";
import {
  backfillSpend,
  DesktopAlerts,
  dailyCapUsd,
  dailyCapWithSource,
  every,
  HOUR_MS,
  Housekeeping,
  type HousekeepingJob,
  intakePollJob,
  isRunnable,
  PreviewSupervisor,
  runLoop,
  runnerSettings,
  type StopMode,
  staleWaitsJob,
} from "@apptoria/orchestrator";
import { dailyBackupJob, runScheduledBackup } from "./backup-command.js";
import { compose } from "./compose.js";
import { capLine, loadDailyCap, spentToday, todayLine } from "./cost-command.js";
import { commandPrefix, nextStepHints } from "./hints.js";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import {
  buildId,
  cliEntry,
  isRunnerDead,
  realEnv,
  runnerPaths,
  startDaemon,
} from "./runner-process.js";
import { localTime } from "./status.js";
import { EXIT, parse, UsageError } from "./task-command.js";

const USAGE =
  "apptoria runner start|stop|status|logs|restart|autostart (see apptoria help for the options)";

function envOf(io: Io): RuntimeEnv {
  return loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
}

function positiveInt(value: unknown, flag: string): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1)
    throw new UsageError(`${flag} must be a whole number of 1 or more`);
  return n;
}

/** `apptoria runner <subcommand>` (design 5.7 and 6.1). */
export async function runnerCommand(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "start":
      return startCommand(rest, io);
    case "stop":
      return stopCommand(rest, io);
    case "status":
      return statusCommand(rest, io);
    case "logs":
      return logsCommand(rest, io);
    case "restart":
      return restartCommand(rest, io);
    case "autostart":
      return autostartCommand(rest, io);
    default:
      throw new UsageError(`Usage: ${USAGE}`);
  }
}

async function startCommand(argv: string[], io: Io): Promise<number> {
  const { values } = parse(argv, {
    foreground: { type: "boolean" },
    once: { type: "boolean" },
    slots: { type: "string" },
  });
  const slots = positiveInt(values.slots, "--slots");
  if (values.foreground || values.once) {
    return foreground(io, {
      ...(slots !== undefined ? { slots } : {}),
      once: Boolean(values.once),
    });
  }
  return start(io, slots);
}

async function start(io: Io, slots?: number): Promise<number> {
  const env = envOf(io);
  const paths = runnerPaths(env);
  const result = await startDaemon(io, env, slots !== undefined ? { slots } : {});
  if (result.status === "running") {
    io.out(
      `The runner is already running (pid ${result.runner.pid}, since ${localTime(result.runner.startedAt)}). Log: ${paths.log}`,
    );
    return EXIT.ok;
  }
  if (result.status === "started") {
    io.out(`Runner started (pid ${result.runner.pid}). Log: ${paths.log}`);
    return EXIT.ok;
  }
  io.err(`The runner did not start. Last lines of ${paths.log}:`);
  for (const line of result.logTail) io.err(`  ${line}`);
  return EXIT.error;
}

/** Notices go to `notices.jsonl` and to the runner log. */
class LogNotifier implements Notifier {
  constructor(private readonly log: (line: string) => void) {}
  async notify(n: { taskId: string; level: string; message: string }): Promise<void> {
    this.log(`[${n.level}] ${n.taskId}: ${n.message}`);
  }
}

/**
 * The hourly log rotation job (design 5.8): `runner.log` over 5 MB is rotated in place (the
 * daemon itself appends to it), and task logs of finished tasks older than 30 days are deleted.
 */
export function logRotationJob(input: {
  paths: ReturnType<typeof runnerPaths>;
  isFinished: (taskId: string) => Promise<boolean>;
  now: () => Date;
}): HousekeepingJob {
  return {
    name: "log rotation",
    isDue: every(HOUR_MS),
    run: async () => {
      const rotated = rotateInPlace(input.paths.log);
      const deleted = await pruneTaskLogs(input.paths.tasksDir, input.isFinished, {
        now: input.now(),
      });
      const parts: string[] = [];
      if (rotated) parts.push("rotated runner.log");
      if (deleted.length > 0) parts.push(`deleted the logs of ${deleted.join(", ")}`);
      return parts.length > 0 ? parts.join("; ") : undefined;
    },
  };
}

/**
 * The daemon itself (`runner start --foreground`, also the container command): register, write
 * `runner.json`, and run the loop with one worker process per task. It never runs an agent.
 */
async function foreground(io: Io, options: { slots?: number; once: boolean }): Promise<number> {
  const env = envOf(io);
  const config = await loadFactoryConfig(env.configPath);
  const settings = runnerSettings(
    config,
    options.slots !== undefined ? { slots: options.slots } : {},
  );
  const paths = runnerPaths(env);
  mkdirSync(paths.tasksDir, { recursive: true });
  const scrub = makeScrubber(io.env);
  const log = (line: string) => io.out(scrub(`${new Date().toISOString()} ${line}`));
  const host = hostname();
  const runnerId = randomBytes(8).toString("hex");
  const build = buildId(io.factoryRoot);
  const registry = new SqliteRunnerRegistry({ path: env.dbPath });
  const notifier = new CompositeNotifier([new FileNotifier(paths.notices), new LogNotifier(log)]);
  const app = compose(env, config, { ...io, isTTY: false }, { interactive: false, notifier });
  try {
    const registered = await registry.register(
      { runnerId, tenantId: env.tenantId, host, pid: process.pid, build, slots: settings.slots },
      isRunnerDead,
    );
    if (!registered.registered) {
      log(`Another runner is live (pid ${registered.live.pid}); this one exits.`);
      return EXIT.ok;
    }
    writeFileSync(
      paths.info,
      `${JSON.stringify(
        {
          runnerId,
          pid: process.pid,
          startedAt: registered.runner.startedAt,
          build,
          slots: settings.slots,
          log: paths.log,
          note: "For humans only; the factory database is the truth.",
        },
        null,
        2,
      )}\n`,
    );
    log(
      `Runner ${runnerId} started (pid ${process.pid}, ${settings.slots} slots, build ${build}).`,
    );
    // The first runner start reads the run folders into the spend ledger once (design 5.7).
    try {
      if (!(await app.ledger.backfilled(env.tenantId))) {
        const count = await backfillSpend(
          { store: app.store, runLog: app.runLog, ledger: app.ledger },
          env.tenantId,
        );
        await app.ledger.markBackfilled(env.tenantId);
        log(`Spend ledger filled from ${count} step record(s) in the run folders.`);
      }
    } catch (error) {
      log(`Could not fill the spend ledger: ${(error as Error).message}`);
    }
    const cap = dailyCapUsd(config, env);
    // Milestone 8 item 31: status shows the runner's cap and where it came from.
    const capSource = dailyCapWithSource(config, env);
    await registry.recordDailyCap(env.tenantId, {
      runnerId,
      ...(capSource.capUsd !== undefined ? { capUsd: capSource.capUsd } : {}),
      source: capSource.source,
    });
    const clock = new SystemClock();
    const hints = (record: TaskRecord) => nextStepHints(record, commandPrefix(io.env));
    // Milestone 8 item 28: desktop notifications from the runner (a toast on Windows).
    const desktopOn = (config.notifications?.desktop ?? true) && env.notificationsOff !== true;
    const alerts = desktopOn
      ? new DesktopAlerts({
          tenantId: env.tenantId,
          notifier: new WindowsToastNotifier({ log }),
          clock,
          prefix: commandPrefix(io.env),
          ledger: app.ledger,
          ...(cap !== undefined ? { dailyCapUsd: cap } : {}),
          hints,
          log,
        })
      : undefined;
    if (!desktopOn) {
      log(
        `Desktop notifications off (${env.notificationsOff === true ? "APPTORIA_NOTIFICATIONS" : "notifications.desktop"}).`,
      );
    }
    const housekeeping = new Housekeeping(
      [
        dailyBackupJob({
          backupsDir: env.backupsDir,
          intervalHours: config.backup?.intervalHours ?? BACKUP_DEFAULTS.intervalHours,
          run: () => runScheduledBackup({ factoryRoot: io.factoryRoot, env: realEnv(io) }),
          notifier,
          scrub,
        }),
        staleWaitsJob({
          tenantId: env.tenantId,
          store: app.store,
          runLog: app.runLog,
          notifier,
          clock,
          orchestrator: app.orchestrator,
          limits: config.limits,
          hints,
          log,
        }),
        // Polls the intake channels once a minute; none in phase 1 (milestone 5 design 10).
        ...(app.orchestrator.intakeChannels.length > 0
          ? [intakePollJob(() => app.orchestrator.pollIntake())]
          : []),
        logRotationJob({
          paths,
          isFinished: async (taskId) => {
            const record = await app.store.get(env.tenantId, taskId);
            return record !== undefined && TERMINAL_STATES.has(record.state);
          },
          now: () => clock.now(),
        }),
      ],
      { clock, log },
    );
    // Previews are child processes of this runner (milestone 6 design 6.7).
    const previewConfig = previewSettings(config);
    const previews = new PreviewSupervisor({
      tenantId: env.tenantId,
      previews: app.previews,
      host: new LocalPreviewHost({ projectHost: app.host, tempDir: env.tempDir }),
      projectHost: app.host,
      projects: app.projects,
      store: app.store,
      runLog: app.runLog,
      notifier,
      clock,
      settings: previewConfig,
      runnerId,
      hostName: host,
      secrets: secretNeedles(io.env),
      prefix: commandPrefix(io.env),
      liveness: (now) => localLiveness(now),
      enabled: previewConfig.enabled && !env.previewsOff,
      log,
      ...(alerts
        ? {
            onReady: async (taskId: string, previewId: string) => {
              const record = await app.store.get(env.tenantId, taskId);
              if (record) await alerts.previewReady(record, previewId);
            },
          }
        : {}),
    });
    try {
      await previews.startup();
    } catch (error) {
      log(`Could not check the previews of an earlier runner: ${(error as Error).message}`);
    }
    let localStop: StopMode | undefined;
    const onSignal = () => {
      localStop = "now";
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);
    try {
      await runLoop(
        {
          tenantId: env.tenantId,
          runnerId,
          host,
          queue: app.store,
          store: app.store,
          registry,
          runner: new ChildProcessTaskRunner({
            entry: cliEntry(io.factoryRoot),
            cwd: io.factoryRoot,
            logDir: paths.tasksDir,
            env: realEnv(io),
          }),
          notifier,
          clock,
          orchestrator: app.orchestrator,
          settings,
          liveness: (now) => localLiveness(now),
          hints,
          lastLogLine: (taskId) => lastLine(paths.taskLog(taskId)),
          log,
          ledger: app.ledger,
          ...(cap !== undefined ? { dailyCapUsd: cap } : {}),
          housekeeping,
          previews,
          // Milestone 7 design 5.5: the repair pass over file turns.
          turns: { tick: () => app.orchestrator.tickTurns(env.tenantId) },
          ...(alerts ? { alerts } : {}),
        },
        { once: options.once, localStop: () => localStop },
      );
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    return EXIT.ok;
  } finally {
    await registry.close();
    await app.close();
  }
}

const POLL_MS = 500;
const PROGRESS_MS = 10_000;

async function stopCommand(argv: string[], io: Io): Promise<number> {
  const { values } = parse(argv, { now: { type: "boolean" }, wait: { type: "string" } });
  const wait = values.wait === undefined ? 600 : Number(values.wait);
  if (!Number.isFinite(wait) || wait < 0)
    throw new UsageError("--wait must be a number of seconds");
  return stop(io, values.now ? "now" : "drain", wait);
}

/**
 * Asks the runner to stop through the database, which the daemon reads on every tick: the same
 * on Windows and POSIX, with no signal. `drain` lets each worker finish its current step.
 */
async function stop(io: Io, mode: StopMode, waitSeconds: number): Promise<number> {
  const env = envOf(io);
  const registry = new SqliteRunnerRegistry({ path: env.dbPath });
  const store = new SqliteTaskStore({ path: env.dbPath });
  try {
    const live = await registry.live(env.tenantId, isRunnerDead);
    if (!live) {
      io.out("The runner is not running.");
      return EXIT.ok;
    }
    await registry.requestStop(env.tenantId, mode);
    io.out(
      mode === "now"
        ? `Stopping the runner now (pid ${live.pid}). The steps in flight run again on the next start.`
        : `Asked the runner (pid ${live.pid}) to stop after the current steps.`,
    );
    const deadline = Date.now() + waitSeconds * 1000;
    let reported = Date.now();
    for (;;) {
      if (!(await registry.live(env.tenantId, isRunnerDead))) {
        io.out("The runner stopped.");
        const stopped = await previewsStoppedWith(env, live.runnerId);
        if (stopped > 0) {
          io.out(`${stopped} preview${stopped === 1 ? "" : "s"} stopped with the runner.`);
        }
        return EXIT.ok;
      }
      if (Date.now() >= deadline) break;
      if (Date.now() - reported >= PROGRESS_MS) {
        reported = Date.now();
        const mine = (await store.liveLeases(env.tenantId)).filter(
          (l) => l.runnerId === live.runnerId,
        );
        if (mine.length > 0) {
          io.out(`Still finishing: ${mine.map((l) => l.taskId).join(", ")}`);
        }
      }
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    io.err(
      `The runner is still running after ${waitSeconds} seconds. Check: ${commandPrefix(io.env)} runner status, or stop it with --now.`,
    );
    return EXIT.error;
  } finally {
    await registry.close();
    await store.close();
  }
}

/** The waiting claim rows of the tenant (milestone 7 design 9.2), in line order. */
async function waitingForTurn(env: RuntimeEnv): Promise<StatusView["waitingForTurn"]> {
  if (!existsSync(env.dbPath)) return [];
  const claims = new SqliteFileClaimStore({ path: env.dbPath });
  try {
    return (await claims.list(env.tenantId, { statuses: ["waiting"] })).map((c) => ({
      taskId: c.taskId,
      projectId: c.projectId,
    }));
  } finally {
    await claims.close();
  }
}

/** Previews the runner stopped when it stopped (milestone 6 design 6.5 and 11.2). */
async function previewsStoppedWith(env: RuntimeEnv, runnerId: string): Promise<number> {
  const previews = new SqlitePreviewStore({ path: env.dbPath });
  try {
    const rows = await previews.list(env.tenantId, { statuses: ["stopped"] });
    return rows.filter((r) => r.runnerId === runnerId && r.reason === "runner_stopped").length;
  } finally {
    await previews.close();
  }
}

/** Previews the live runner serves: running rows under its id. */
async function previewsServedBy(
  env: RuntimeEnv,
  runnerId: string | undefined,
): Promise<{ previewId: string; taskId: string; port?: number; url?: string }[]> {
  if (runnerId === undefined) return [];
  const previews = new SqlitePreviewStore({ path: env.dbPath });
  try {
    const rows = await previews.list(env.tenantId, { statuses: ["running"] });
    return rows
      .filter((r) => r.runnerId === runnerId)
      .map((r) => ({
        taskId: r.taskId,
        previewId: r.previewId,
        ...(r.port !== undefined ? { port: r.port } : {}),
        ...(r.url !== undefined ? { url: r.url } : {}),
      }));
  } finally {
    await previews.close();
  }
}

type StatusView = {
  running: boolean;
  runner?: RunnerInfo;
  slotsInUse: number;
  tasks: { taskId: string; state: string; since: string; owner: string }[];
  queued: string[];
  deferred: { taskId: string; until: string; reason?: string }[];
  build: string;
  outdated: boolean;
  /** Spend since local midnight and the daily cap (undefined: none). */
  todayUsd: number;
  dailyCapUsd?: number;
  /** Previews the runner serves (milestone 6 design 11.2). */
  previews: { taskId: string; previewId: string; port?: number; url?: string }[];
  /** Tasks that wait for a turn on files, by product (milestone 7 design 9.2). */
  waitingForTurn: { taskId: string; projectId: string }[];
};

function statusView(
  runner: RunnerInfo | undefined,
  leases: Lease[],
  records: TaskRecord[],
  build: string,
  now: Date,
): Omit<StatusView, "todayUsd" | "dailyCapUsd" | "previews" | "waitingForTurn"> {
  const byId = new Map(records.map((r) => [r.task.id, r]));
  const leased = new Set(leases.map((l) => l.taskId));
  const forRunner = records.filter((r) => r.dispatch === "runner" && isRunnable(r.state));
  return {
    running: runner !== undefined,
    ...(runner ? { runner } : {}),
    slotsInUse: leases.length,
    tasks: leases.map((l) => ({
      taskId: l.taskId,
      state: byId.get(l.taskId)?.state ?? l.stateAtClaim,
      since: l.claimedAt,
      owner: l.ownerKind === "runner" ? "runner" : "foreground",
    })),
    queued: forRunner
      .filter(
        (r) => !leased.has(r.task.id) && (!r.notBefore || Date.parse(r.notBefore) <= now.getTime()),
      )
      .map((r) => r.task.id),
    deferred: forRunner
      .filter(
        (r) => !leased.has(r.task.id) && r.notBefore && Date.parse(r.notBefore) > now.getTime(),
      )
      .map((r) => ({
        taskId: r.task.id,
        until: r.notBefore as string,
        ...(r.waitReason ? { reason: r.waitReason } : {}),
      })),
    build,
    outdated: runner !== undefined && runner.build !== build,
  };
}

/** `runner status [--json]`: exit 0 when running, 4 when not. */
async function statusCommand(argv: string[], io: Io): Promise<number> {
  const { values } = parse(argv, { json: { type: "boolean" } });
  const env = envOf(io);
  const prefix = commandPrefix(io.env);
  const registry = new SqliteRunnerRegistry({ path: env.dbPath });
  const store = new SqliteTaskStore({ path: env.dbPath });
  const ledger = new SqliteCostLedger({ path: env.dbPath });
  try {
    const runner = await registry.live(env.tenantId, isRunnerDead);
    const cap = await loadDailyCap(env);
    const view: StatusView = {
      ...statusView(
        runner,
        await store.liveLeases(env.tenantId),
        await store.list(env.tenantId),
        buildId(io.factoryRoot),
        new Date(),
      ),
      todayUsd: await spentToday(ledger, env.tenantId),
      ...(cap !== undefined ? { dailyCapUsd: cap } : {}),
      previews: await previewsServedBy(env, runner?.runnerId),
      waitingForTurn: await waitingForTurn(env),
    };
    if (values.json) {
      io.out(JSON.stringify(view, null, 2));
      return runner ? EXIT.ok : EXIT.notRunning;
    }
    if (!runner) {
      io.out(`Runner: not running. Start it with: ${prefix} runner start`);
    } else {
      io.out(
        `Runner: running (pid ${runner.pid}, ${view.slotsInUse} of ${runner.slots} slots, since ${localTime(runner.startedAt)})`,
      );
      if (runner.statusNote) io.out(`Note: ${runner.statusNote}`);
      if (runner.stopRequest) io.out(`Stopping (${runner.stopRequest}).`);
    }
    for (const t of view.tasks) {
      io.out(`  ${t.taskId}  ${t.state.padEnd(16)} since ${localTime(t.since)}  (${t.owner})`);
    }
    io.out(
      `Queued for the runner: ${view.queued.length}${view.queued.length ? ` (${view.queued.join(", ")})` : ""}`,
    );
    for (const d of view.deferred) {
      io.out(`  ${d.taskId}  waits until ${localTime(d.until)}${d.reason ? `: ${d.reason}` : ""}`);
    }
    if (runner) {
      const ports = view.previews
        .flatMap((p) => (p.port !== undefined ? [p.port] : []))
        .sort((a, b) => a - b);
      io.out(
        `Previews: ${view.previews.length} running${ports.length > 0 ? ` (ports ${ports.join(", ")})` : ""}`,
      );
    }
    if (view.waitingForTurn.length > 0) {
      const products = [...new Set(view.waitingForTurn.map((w) => w.projectId))];
      const n = view.waitingForTurn.length;
      io.out(
        `Turns: ${n} task${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""} (${products.join(", ")}); details: ${prefix} turn`,
      );
    }
    // Milestone 8 item 31: the runner's own cap when it recorded one.
    const runnerCap = runner ? await registry.dailyCap(env.tenantId, runner.runnerId) : undefined;
    io.out(
      runnerCap
        ? capLine(view.todayUsd, {
            runner: runnerCap,
            runnerLive: true,
            shell: { source: "default" },
          })
        : todayLine(view.todayUsd, view.dailyCapUsd),
    );
    io.out(`Build: ${view.build}${runner ? ` (runner: ${runner.build})` : ""}`);
    if (view.outdated) {
      io.out(`The runner is running an older build. Restart it: ${prefix} runner restart`);
    }
    return runner ? EXIT.ok : EXIT.notRunning;
  } finally {
    await registry.close();
    await store.close();
    await ledger.close();
  }
}

/** `runner logs [--task T-NNNN | --notices] [--lines n] [--follow]` */
async function logsCommand(argv: string[], io: Io): Promise<number> {
  const { values } = parse(argv, {
    task: { type: "string" },
    notices: { type: "boolean" },
    lines: { type: "string" },
    follow: { type: "boolean" },
  });
  if (values.task !== undefined && values.notices) {
    throw new UsageError("Use --task or --notices, not both");
  }
  if (typeof values.task === "string" && !/^T-\d{4,}$/.test(values.task)) {
    throw new UsageError(`Invalid task id ${values.task} (expected T-NNNN)`);
  }
  const lines = positiveInt(values.lines, "--lines") ?? 40;
  const paths = runnerPaths(envOf(io));
  const file =
    typeof values.task === "string"
      ? paths.taskLog(values.task)
      : values.notices
        ? paths.notices
        : paths.log;
  if (!existsSync(file)) {
    io.out(`No log yet at ${file}`);
    if (!values.follow) return EXIT.ok;
  }
  for (const line of await tailLines(file, lines)) io.out(line);
  if (values.follow) {
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.once("SIGINT", onSignal);
    let pending = "";
    try {
      await follow(
        file,
        (text) => {
          const parts = (pending + text).split(/\r?\n/);
          pending = parts.pop() ?? "";
          for (const part of parts) io.out(part);
        },
        { signal: controller.signal },
      );
    } finally {
      process.off("SIGINT", onSignal);
    }
  }
  return EXIT.ok;
}

/** `runner restart`: stop (draining, as `stop`), then start. */
async function restartCommand(argv: string[], io: Io): Promise<number> {
  const { values } = parse(argv, {
    now: { type: "boolean" },
    wait: { type: "string" },
    slots: { type: "string" },
  });
  const wait = values.wait === undefined ? 600 : Number(values.wait);
  if (!Number.isFinite(wait) || wait < 0)
    throw new UsageError("--wait must be a number of seconds");
  const slots = positiveInt(values.slots, "--slots");
  const stopped = await stop(io, values.now ? "now" : "drain", wait);
  if (stopped !== EXIT.ok) return stopped;
  return start(io, slots);
}

/**
 * `runner autostart --print` (design 5.7): prints how to start the runner at logon for this
 * install. The factory writes nothing outside its folder and installs nothing.
 */
async function autostartCommand(argv: string[], io: Io): Promise<number> {
  const { values } = parse(argv, { print: { type: "boolean" } });
  if (!values.print) {
    throw new UsageError(
      "The factory never installs an autostart. Use: apptoria runner autostart --print",
    );
  }
  const root = io.factoryRoot.replace(/[\\/]+$/, "");
  io.out("Windows: save these two lines as apptoria-runner.cmd in your Startup folder");
  io.out("(press Win+R, type shell:startup, press Enter):");
  io.out("");
  io.out(`cd /d "${root}"`);
  io.out("corepack pnpm apptoria runner start");
  io.out("");
  io.out("Linux: save this as ~/.config/systemd/user/apptoria-runner.service, then run");
  io.out("systemctl --user enable --now apptoria-runner:");
  io.out("");
  io.out("[Unit]");
  io.out("Description=ApptorIA factory runner");
  io.out("");
  io.out("[Service]");
  io.out(`WorkingDirectory=${root}`);
  io.out(
    `ExecStart=${process.execPath} --disable-warning=ExperimentalWarning ${cliEntry(root)} runner start --foreground`,
  );
  io.out("Restart=no");
  io.out("");
  io.out("[Install]");
  io.out("WantedBy=default.target");
  io.out("");
  io.out("Nothing was written. To undo, delete the file you saved.");
  return EXIT.ok;
}
