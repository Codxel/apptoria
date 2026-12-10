import {
  type Claim,
  type CostLedger,
  type Lease,
  type Liveness,
  leaseIsDead,
  type RunnerRegistry,
  type RunningTask,
  type TaskQueue,
  type TaskRecord,
  type TaskRunner,
  type WorkerExit,
} from "@apptoria/core";
import { dailyGate } from "../budget.js";
import {
  deferBriefly,
  type ExitDeps,
  handleAbandon,
  handleExit,
  type RunnerSettings,
} from "./exits.js";
import type { Housekeeping } from "./housekeeping.js";
import { RUNNABLE_STATES } from "./runnable.js";

const pad2 = (n: number) => String(n).padStart(2, "0");

function localDate(d: Date): string {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/**
 * The daily cap before a claim: the pause note when today's spend is at the cap, else
 * undefined. A ledger failure never stops claims (the gate before each step checks again).
 */
async function dailyCapPause(deps: LoopDeps): Promise<string | undefined> {
  const cap = deps.dailyCapUsd;
  if (cap === undefined || !deps.ledger) return undefined;
  const now = deps.clock.now();
  const start = deps.clock.startOfLocalDay(now);
  let today: number;
  try {
    today = await deps.ledger.total({ tenantId: deps.tenantId, since: start.toISOString() });
  } catch (error) {
    log(deps, `Could not read today's spend: ${(error as Error).message}`);
    return undefined;
  }
  const gate = dailyGate(today, cap);
  if (gate.ok) return undefined;
  const midnight = new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
  return `paused: daily cap $${today.toFixed(2)} of $${cap.toFixed(2)}, resumes ${localDate(midnight)} 00:00`;
}

/** Everything the loop talks to (design 5.5). Ports only, so it runs with a fake clock. */
export type LoopDeps = Omit<ExitDeps, "queue" | "settings"> & {
  runnerId: string;
  host: string;
  queue: TaskQueue;
  registry: Pick<RunnerRegistry, "heartbeat" | "markStopped">;
  runner: TaskRunner;
  settings: RunnerSettings;
  /** The liveness facts of this machine at a time (pids, boot time, host). */
  liveness: (now: Date) => Liveness;
  /** Today's spend, for the daily cap (design section 8). */
  ledger?: Pick<CostLedger, "total">;
  /** The factory's daily spend cap in USD; undefined means none. */
  dailyCapUsd?: number;
  /** Periodic jobs (design 5.8), at most one running at a time. */
  housekeeping?: Pick<Housekeeping, "tick" | "idle">;
  /** The preview supervisor (milestone 6 design 6.7): ticked after housekeeping, shut down before the runner is marked stopped. */
  previews?: { tick(): Promise<void>; shutdown(): Promise<unknown> };
  /** File turns (milestone 7 design 5.5): the repair pass, ticked after the previews. */
  turns?: { tick(): Promise<void> };
  /** Desktop notifications (milestone 8 item 28): the daily spend warning, ticked last. */
  alerts?: { settled(record: TaskRecord): Promise<void>; tick(): Promise<void> };
};

type Running = { lease: Lease; task: RunningTask; exit?: WorkerExit; yieldAsked?: boolean };

/** What the loop keeps between ticks. */
export type LoopState = {
  /** This runner's workers, by lease id. */
  running: Map<string, Running>;
  lastTickAt?: number;
  /** Shown in `runner status`: the daily cap pause. */
  statusNote?: string;
};

export function newLoopState(): LoopState {
  return { running: new Map() };
}

export type StopMode = "drain" | "now";

export type TickOptions = {
  /** Exit when nothing runs and nothing could be claimed (tests, CI, the fake smoke). */
  once?: boolean;
  /** A stop asked for in this process (a signal in a foreground runner). */
  localStop?: () => StopMode | undefined;
};

export type TickResult = { exit: false } | { exit: true; reason: string };

function strongest(...modes: (StopMode | undefined)[]): StopMode | undefined {
  if (modes.includes("now")) return "now";
  return modes.includes("drain") ? "drain" : undefined;
}

function log(deps: LoopDeps, line: string): void {
  deps.log?.(line);
}

/** Starts a worker for a claim and records its exit when it comes. */
function start(deps: LoopDeps, state: LoopState, claim: Claim): void {
  const { lease } = claim;
  const task = deps.runner.start(claim);
  const entry: Running = { lease, task };
  task.exit.then(
    (exit) => {
      entry.exit = exit;
    },
    (error: unknown) => {
      entry.exit = {
        kind: "crashed",
        detail: error instanceof Error ? error.message : String(error),
      };
    },
  );
  state.running.set(lease.leaseId, entry);
  const pid = task.pid !== undefined ? `, pid ${task.pid}` : "";
  log(deps, `Started ${lease.taskId} at ${claim.record.state}${pid}`);
}

/** Step 2: workers that finished since the last tick. */
async function collectExits(deps: LoopDeps, state: LoopState): Promise<void> {
  for (const [leaseId, entry] of [...state.running]) {
    if (!entry.exit) continue;
    state.running.delete(leaseId);
    const detail = entry.exit.kind === "crashed" ? `: ${entry.exit.detail}` : "";
    log(deps, `${entry.lease.taskId} worker ended ${entry.exit.kind}${detail}`);
    await handleExit(deps, entry.lease, entry.exit);
  }
}

/** Step 3: leases that are dead (design 5.6), treated as crashed with outcome expired. */
async function reapDead(deps: LoopDeps, state: LoopState, live: Lease[]): Promise<void> {
  const liveness = deps.liveness(deps.clock.now());
  const dead = live.filter((lease) => leaseIsDead(lease, liveness));
  if (dead.length === 0) return;
  const ids = new Set(dead.map((lease) => lease.leaseId));
  for (const lease of dead) {
    const own = state.running.get(lease.leaseId);
    if (!own) continue;
    // One of this runner's own workers stopped heartbeating: it stalled. Kill it first.
    log(deps, `${lease.taskId} worker stalled; killing it`);
    state.running.delete(lease.leaseId);
    await own.task.kill();
  }
  const reaped = await deps.queue.reap(deps.tenantId, (lease) => ids.has(lease.leaseId));
  for (const lease of reaped) {
    log(deps, `Reaped the dead lease of ${lease.taskId} (claimed ${lease.claimedAt})`);
    await handleAbandon(deps, lease, lease.abandonCount, undefined);
  }
}

/** Step 4: a kill request that the worker did not honor within the grace. */
async function enforceKills(deps: LoopDeps, state: LoopState, live: Lease[]): Promise<void> {
  const now = deps.clock.now().getTime();
  for (const lease of live) {
    if (lease.request !== "kill" || lease.requestedAt === undefined) continue;
    const own = state.running.get(lease.leaseId);
    if (!own || own.exit) continue;
    if (now - Date.parse(lease.requestedAt) <= deps.settings.killGraceMs) continue;
    log(deps, `${lease.taskId} did not stop after a kill request; killing it`);
    state.running.delete(lease.leaseId);
    await own.task.kill();
    await deps.queue.release(lease.leaseId, "stopped", "killed on request");
    await deferBriefly(deps, lease.taskId, "stopped on request");
  }
}

/** Step 5, `now`: kills every worker and releases its lease as stopped (not an abandon). */
async function stopNow(deps: LoopDeps, state: LoopState): Promise<void> {
  for (const [leaseId, entry] of [...state.running]) {
    state.running.delete(leaseId);
    log(deps, `Stopping ${entry.lease.taskId} now`);
    await entry.task.kill();
    await deps.queue.release(leaseId, "stopped", "runner stopped now");
  }
}

/**
 * One iteration of the runner (design 5.5): heartbeat, collect exits, reap dead leases, enforce
 * kill requests, handle a stop, claim at most one task unless the daily cap is reached, and
 * start at most one due housekeeping job.
 */
export async function runnerTick(
  deps: LoopDeps,
  state: LoopState,
  options: TickOptions = {},
): Promise<TickResult> {
  // Let exits that already happened reach their callbacks.
  await new Promise((resolve) => setImmediate(resolve));
  const now = deps.clock.now().getTime();
  // A long gap (sleep, a stalled machine): give workers a tick to heartbeat before reaping.
  const gap = state.lastTickAt !== undefined && now - state.lastTickAt > deps.settings.leaseMs / 2;
  state.lastTickAt = now;

  // 1. Runner heartbeat and the stop request.
  const beat = await deps.registry.heartbeat(deps.runnerId, state.statusNote);
  const stop = strongest(beat.stopRequest, options.localStop?.());

  // 2. Exits.
  await collectExits(deps, state);

  // 3 and 4. Dead leases and kill requests.
  let live = await deps.queue.liveLeases(deps.tenantId);
  if (gap) {
    log(deps, "Long pause since the last tick; not reaping this time");
  } else {
    await reapDead(deps, state, live);
    live = await deps.queue.liveLeases(deps.tenantId);
  }
  await enforceKills(deps, state, live);

  // 5. Stop.
  if (stop === "now") {
    await stopNow(deps, state);
    return { exit: true, reason: "stopped now" };
  }
  if (stop === "drain") {
    for (const entry of state.running.values()) {
      if (entry.yieldAsked) continue;
      entry.yieldAsked = true;
      await deps.queue.request(deps.tenantId, entry.lease.taskId, "yield");
    }
    if (state.running.size === 0) return { exit: true, reason: "stopped after draining" };
    return { exit: false };
  }

  // 6. Claim one task while a slot is free and the daily cap allows.
  let claimed = false;
  let paused: string | undefined;
  if (state.running.size < deps.settings.slots) {
    paused = await dailyCapPause(deps);
    if (paused !== state.statusNote) {
      log(deps, paused ? `Claims ${paused}` : "Claims resumed: under the daily cap");
      if (paused) state.statusNote = paused;
      else delete state.statusNote;
    }
  }
  if (!paused && state.running.size < deps.settings.slots) {
    const claim = await deps.queue.claimNext({
      tenantId: deps.tenantId,
      owner: { kind: "runner", runnerId: deps.runnerId, host: deps.host },
      leaseMs: deps.settings.leaseMs,
      runnableStates: RUNNABLE_STATES,
      maxActive: deps.settings.slots,
    });
    if (claim) {
      claimed = true;
      try {
        start(deps, state, claim);
      } catch (error) {
        const detail = `could not start the worker: ${(error as Error).message}`;
        log(deps, `${claim.lease.taskId} ${detail}`);
        const { abandonCount } = await deps.queue.release(claim.lease.leaseId, "crashed", detail);
        await handleAbandon(deps, claim.lease, abandonCount, detail);
      }
    }
  }

  // 7. Housekeeping: start one due job when none runs.
  await deps.housekeeping?.tick();

  // 7b. Previews (milestone 6 design 6.7): a failure is logged and never leaves the tick.
  if (deps.previews) {
    try {
      await deps.previews.tick();
    } catch (error) {
      log(deps, `Preview tick failed: ${(error as Error).message}`);
    }
  }

  // 7c. File turns (milestone 7 design 5.5): the same error handling as the preview tick.
  if (deps.turns) {
    try {
      await deps.turns.tick();
    } catch (error) {
      log(deps, `Turn tick failed: ${(error as Error).message}`);
    }
  }

  // 7d. Desktop notifications (milestone 8 item 28): the 80 percent warning, once a day.
  await deps.alerts?.tick().catch((error: unknown) => {
    log(deps, `Desktop notification tick failed: ${(error as Error).message}`);
  });

  // 8. --once: exit when idle.
  if (options.once && state.running.size === 0 && !claimed) return { exit: true, reason: "idle" };
  return { exit: false };
}

/**
 * Repeats `runnerTick` every `pollMs` until it says exit, then marks the runner stopped. A tick
 * never throws out of the loop: a failure (a busy database) is logged and the next tick retries.
 */
export async function runLoop(
  deps: LoopDeps,
  options: TickOptions & { state?: LoopState } = {},
): Promise<string> {
  const state = options.state ?? newLoopState();
  let reason: string;
  for (;;) {
    let result: TickResult;
    try {
      result = await runnerTick(deps, state, options);
    } catch (error) {
      log(deps, `Tick failed: ${(error as Error).message}`);
      result = { exit: false };
    }
    if (result.exit) {
      reason = result.reason;
      break;
    }
    await deps.clock.sleep(deps.settings.pollMs);
  }
  // A housekeeping job in flight finishes before the runner is marked stopped.
  await deps.housekeeping?.idle();
  // Every preview of this runner stops with it (milestone 6 design 6.5).
  if (deps.previews) {
    try {
      const stopped = await deps.previews.shutdown();
      if (typeof stopped === "number" && stopped > 0) {
        log(deps, `${stopped === 1 ? "1 preview" : `${stopped} previews`} stopped with the runner`);
      }
    } catch (error) {
      log(deps, `Could not stop the previews: ${(error as Error).message}`);
    }
  }
  try {
    await deps.registry.markStopped(deps.runnerId, reason);
  } catch (error) {
    log(deps, `Could not mark the runner stopped: ${(error as Error).message}`);
  }
  log(deps, `Runner ${deps.runnerId} ${reason}`);
  return reason;
}
