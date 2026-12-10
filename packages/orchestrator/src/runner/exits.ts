import {
  type Clock,
  type FactoryConfig,
  type Lease,
  type LeaseOutcome,
  type Notifier,
  RUNNER_DEFAULTS,
  type TaskQueue,
  type TaskRecord,
  type TaskStore,
  TERMINAL_STATES,
  WAITING_STATES,
  type WorkerExit,
} from "@apptoria/core";
import type { Orchestrator } from "../orchestrator.js";
import { isRunnable } from "./runnable.js";

/** Timings and limits of one runner, from `RUNNER_DEFAULTS`, the config, and `--slots`. */
export type RunnerSettings = {
  pollMs: number;
  leaseMs: number;
  /** How often a worker heartbeats its lease. */
  heartbeatMs: number;
  /** Tasks this runner runs at once (`limits.maxConcurrentTasks` unless `--slots`). */
  slots: number;
  maxAbandons: number;
  killGraceMs: number;
  crashRetryMs: number;
  /** A runner whose heartbeat is older than this is dead. */
  runnerDeadSeconds: number;
};

export function runnerSettings(config: FactoryConfig, options: { slots?: number } = {}) {
  const r = config.runner ?? {};
  const leaseMs = (r.leaseSeconds ?? RUNNER_DEFAULTS.leaseSeconds) * 1000;
  const settings: RunnerSettings = {
    pollMs: r.pollMs ?? RUNNER_DEFAULTS.pollMs,
    leaseMs,
    heartbeatMs: Math.min(RUNNER_DEFAULTS.heartbeatSeconds * 1000, Math.floor(leaseMs / 3)),
    slots: options.slots ?? config.limits.maxConcurrentTasks,
    maxAbandons: r.maxAbandons ?? RUNNER_DEFAULTS.maxAbandons,
    killGraceMs: RUNNER_DEFAULTS.killGraceSeconds * 1000,
    crashRetryMs: (r.crashRetrySeconds ?? RUNNER_DEFAULTS.crashRetrySeconds) * 1000,
    runnerDeadSeconds: RUNNER_DEFAULTS.runnerDeadSeconds,
  };
  return settings;
}

/** What the exit rules need (a subset of the loop's dependencies). */
export type ExitDeps = {
  tenantId: string;
  queue: Pick<TaskQueue, "release" | "defer" | "liveLeases">;
  store: Pick<TaskStore, "get">;
  notifier: Notifier;
  clock: Clock;
  orchestrator: Pick<Orchestrator, "blockByFactory">;
  settings: Pick<RunnerSettings, "maxAbandons" | "crashRetryMs">;
  /** The next commands for a task, the same text as `nextStepHints`. */
  hints?: (record: TaskRecord) => string[];
  /** The last line of the task's worker log, for the note of a block. */
  lastLogLine?: (taskId: string) => Promise<string | undefined>;
  log?: (line: string) => void;
  /** Desktop notifications (milestone 8 item 28), when on. */
  alerts?: { settled(record: TaskRecord): Promise<void> };
};

/** How long a task waits when another process holds its task lock or it was killed on request. */
export const LOCKED_RETRY_MS = 60_000;

/** Keeps a task out of the queue for `LOCKED_RETRY_MS`. */
export async function deferBriefly(deps: ExitDeps, taskId: string, reason: string): Promise<void> {
  const at = new Date(deps.clock.now().getTime() + LOCKED_RETRY_MS);
  await deps.queue.defer(deps.tenantId, taskId, at.toISOString(), reason);
}

const OUTCOME: Record<WorkerExit["kind"], LeaseOutcome> = {
  settled: "settled",
  yielded: "yielded",
  locked: "locked",
  // The lease was not live for the worker; ending it again must not count as an abandon.
  lease_invalid: "stopped",
  crashed: "crashed",
};

/** The notice for a task that settled where a human or nothing continues it. */
export function settledNotice(record: TaskRecord, hints: string[]): string {
  const note = record.note ? `: ${record.note}` : "";
  return [`${record.task.id} is ${record.state}${note}`, ...hints].join(" ");
}

/**
 * A worker finished (design 5.5, step 2): release the lease if it is still live, then react to
 * how it ended.
 */
export async function handleExit(deps: ExitDeps, lease: Lease, exit: WorkerExit): Promise<void> {
  const note = exit.kind === "crashed" ? exit.detail : undefined;
  const wasLive =
    exit.kind !== "crashed" ||
    (await deps.queue.liveLeases(deps.tenantId)).some((l) => l.leaseId === lease.leaseId);
  const { abandonCount } = await deps.queue.release(lease.leaseId, OUTCOME[exit.kind], note);
  switch (exit.kind) {
    case "settled": {
      const record = await deps.store.get(deps.tenantId, lease.taskId);
      if (!record || isRunnable(record.state)) return;
      await deps.alerts?.settled(record);
      // blocked was notified by block(); a runnable task was deferred (the daily cap).
      if (record.state === "blocked") return;
      if (WAITING_STATES.has(record.state) || TERMINAL_STATES.has(record.state)) {
        await deps.notifier.notify({
          taskId: lease.taskId,
          level: "info",
          message: settledNotice(record, deps.hints?.(record) ?? []),
        });
      }
      return;
    }
    case "locked":
      await deferBriefly(deps, lease.taskId, "another process holds the task lock");
      return;
    case "crashed":
      // A worker that ended its own lease before dying was killed on request (a cancel): not
      // an abandon, and kept out of the queue so the cancel can take the task lock.
      if (!wasLive) {
        await deferBriefly(deps, lease.taskId, "stopped on request");
        return;
      }
      await handleAbandon(deps, lease, abandonCount, exit.detail);
      return;
    default:
      // yielded, lease_invalid: the task stays with the runner.
      return;
  }
}

/**
 * A run ended with no clean exit: a crash, or a lease reaped as dead. A runner task is retried
 * after `crashRetryMs x abandonCount`; once `maxAbandons` runs in a row ended this way it is
 * blocked with the last log line. A foreground task (dispatch manual) is left to the Operator.
 */
export async function handleAbandon(
  deps: ExitDeps,
  lease: Lease,
  abandonCount: number,
  detail: string | undefined,
): Promise<void> {
  const record = await deps.store.get(deps.tenantId, lease.taskId);
  if (record?.dispatch !== "runner" || !isRunnable(record.state)) return;
  const id = lease.taskId;
  if (abandonCount >= deps.settings.maxAbandons) {
    const last =
      detail?.trim() || (await deps.lastLogLine?.(id).catch(() => undefined)) || "no log output";
    const note = `The run stopped unexpectedly ${abandonCount} times in a row while ${record.state}: ${last}. See runner/tasks/${id}.log, then resume.`;
    try {
      await deps.orchestrator.blockByFactory(deps.tenantId, id, note, {
        crashLimit: { abandons: abandonCount },
      });
      deps.log?.(`Blocked ${id}: ${note}`);
      const blocked = await deps.store.get(deps.tenantId, id);
      if (blocked) await deps.alerts?.settled(blocked);
      return;
    } catch (error) {
      deps.log?.(`Could not block ${id}: ${(error as Error).message}`);
    }
  }
  const delay = deps.settings.crashRetryMs * Math.max(1, abandonCount);
  const at = new Date(deps.clock.now().getTime() + delay);
  await deps.queue.defer(deps.tenantId, id, at.toISOString(), "the last run stopped unexpectedly");
  deps.log?.(`${id} stopped unexpectedly (${abandonCount} in a row); retry at ${at.toISOString()}`);
}
