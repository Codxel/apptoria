import type { TaskState } from "./task.js";

/**
 * A live claim on one task by one working process (design 3.2, 4.1). The process doing the work
 * heartbeats it; a lease that stops heartbeating is reaped.
 */
export type Lease = {
  leaseId: string;
  tenantId: string;
  taskId: string;
  ownerKind: "runner" | "cli";
  runnerId?: string;
  host: string;
  /** The process doing the work; set when the worker adopts the lease. */
  pid?: number;
  stateAtClaim: TaskState;
  claimedAt: string;
  heartbeatAt: string;
  expiresAt: string;
  request?: "yield" | "kill";
  /** When the request was made; the runner's kill grace counts from it. */
  requestedAt?: string;
};

/** How a lease ended. `crashed` and `expired` count as an abandon; `settled` resets the count. */
export type LeaseOutcome = "settled" | "yielded" | "stopped" | "locked" | "crashed" | "expired";

/** A lease with how it ended, for the history in `apptoria status T-NNNN` (design 6.3). */
export type LeaseHistoryEntry = Lease & {
  releasedAt?: string;
  outcome?: LeaseOutcome;
  outcomeNote?: string;
};

export const LEASE_OUTCOMES: readonly LeaseOutcome[] = [
  "settled",
  "yielded",
  "stopped",
  "locked",
  "crashed",
  "expired",
];

/** Timings and limits of the background runner. `runner` in the config overrides some of them. */
export const RUNNER_DEFAULTS = {
  pollMs: 2000,
  leaseSeconds: 90,
  heartbeatSeconds: 20,
  runnerHeartbeatSeconds: 5,
  runnerDeadSeconds: 20,
  maxAbandons: 2,
  killGraceSeconds: 10,
  /** A crashed run is retried after this many seconds times the abandon count. */
  crashRetrySeconds: 60,
} as const;

/** Exit codes of `apptoria worker`. */
export const WORKER_EXIT = {
  settled: 0,
  crashed: 1,
  yielded: 10,
  locked: 11,
  leaseInvalid: 12,
} as const;

/** How a worker ended, as the supervisor sees it (design 4.2). */
export type WorkerExit =
  | { kind: "settled" | "yielded" | "locked" | "lease_invalid" }
  | { kind: "crashed"; detail: string };

/** One registered runner (design 4.3). The database row is the truth; `runner.json` is for humans. */
export type RunnerInfo = {
  runnerId: string;
  tenantId: string;
  host: string;
  pid: number;
  build: string;
  slots: number;
  startedAt: string;
  heartbeatAt: string;
  statusNote?: string;
  stopRequest?: "drain" | "now";
  stoppedAt?: string;
};

/** What decides whether a lease or a runner is dead on this machine, injectable for tests. */
export type Liveness = {
  host: string;
  now: Date;
  isAlive: (pid: number) => boolean;
  /** True if `at` is from before the last boot of this machine. */
  beforeBoot: (at: string, now: Date) => boolean;
};

const UNADOPTED_GRACE_MS = 30_000;
const SAME_HOST_EXPIRY_GRACE_MS = 10 * 60_000;

/**
 * Design 5.6. Same host: the pid is gone; or it was claimed before this boot (pid reuse after a
 * restart); or no pid was adopted and the lease is older than 30 seconds; or it expired more than
 * 10 minutes ago (a live pid with a late heartbeat, such as a laptop that slept, gets that grace).
 * Another host: it expired.
 */
export function leaseIsDead(lease: Lease, live: Liveness): boolean {
  const now = live.now.getTime();
  if (lease.host !== live.host) return Date.parse(lease.expiresAt) < now;
  if (lease.pid !== undefined && !live.isAlive(lease.pid)) return true;
  if (live.beforeBoot(lease.claimedAt, live.now)) return true;
  if (lease.pid === undefined && now - Date.parse(lease.claimedAt) > UNADOPTED_GRACE_MS) {
    return true;
  }
  return now - Date.parse(lease.expiresAt) > SAME_HOST_EXPIRY_GRACE_MS;
}

/**
 * Design 4.3: a runner is dead when it was marked stopped, or its heartbeat is older than
 * `runnerDeadSeconds`, or it is on this host and its pid is gone or it registered before this
 * boot.
 */
export function runnerIsDead(
  runner: RunnerInfo,
  live: Liveness,
  deadSeconds: number = RUNNER_DEFAULTS.runnerDeadSeconds,
): boolean {
  if (runner.stoppedAt !== undefined) return true;
  if (live.now.getTime() - Date.parse(runner.heartbeatAt) > deadSeconds * 1000) return true;
  if (runner.host !== live.host) return false;
  return !live.isAlive(runner.pid) || live.beforeBoot(runner.startedAt, live.now);
}
