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
};

/** How a lease ended. `crashed` and `expired` count as an abandon; `settled` resets the count. */
export type LeaseOutcome = "settled" | "yielded" | "stopped" | "locked" | "crashed" | "expired";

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
} as const;

/** Exit codes of `factory worker`. */
export const WORKER_EXIT = {
  settled: 0,
  crashed: 1,
  yielded: 10,
  locked: 11,
  leaseInvalid: 12,
} as const;
