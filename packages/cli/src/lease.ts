import {
  LeaseKeeper,
  type LeaseKeeperOptions,
  type LeaseQueue,
  localLiveness,
} from "@apptoria/adapters";
import {
  type Lease,
  type Liveness,
  leaseIsDead,
  RUNNER_DEFAULTS,
  type TaskQueue,
  type TaskRecord,
  type TaskStore,
  WAITING_STATES,
} from "@apptoria/core";
import { isRunnable, type Orchestrator } from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";

// The keeper and the dead-lease rule moved to adapters and core so the runner loop and the
// in-process task runner share them (milestone 3 WP3); this module keeps exporting them.
export { LeaseKeeper, type LeaseKeeperOptions, type LeaseQueue, leaseIsDead, localLiveness };
/** What decides whether a lease is dead, injectable for tests. */
export type LeaseLiveness = Liveness;

export type LeaseApp = { store: TaskQueue };

/**
 * The foreground form (design 5.3): lease the task for this process, run `fn` with the keeper,
 * and release the lease as `settled` in `finally`. A dead lease left by an earlier process (a
 * terminal that was closed mid-run) is reaped first. Returns the live lease instead of running
 * when another process holds the task.
 */
export async function withLease<T>(
  app: LeaseApp,
  ref: { tenantId: string; taskId: string },
  fn: (keeper: LeaseKeeper) => Promise<T>,
  options: LeaseKeeperOptions & { liveness?: LeaseLiveness } = {},
): Promise<{ ran: true; value: T } | { ran: false; lease: Lease }> {
  const liveness = options.liveness ?? localLiveness();
  await app.store.reap(ref.tenantId, (l) => l.taskId === ref.taskId && leaseIsDead(l, liveness));
  const leaseMs = options.leaseMs ?? RUNNER_DEFAULTS.leaseSeconds * 1000;
  const pid = options.pid ?? process.pid;
  const claim = await app.store.claimTask({
    tenantId: ref.tenantId,
    taskId: ref.taskId,
    owner: { kind: "cli", host: liveness.host, pid },
    leaseMs,
  });
  if ("refused" in claim) {
    if (claim.refused === "leased") return { ran: false, lease: claim.lease };
    throw new Error(`Task ${ref.taskId} not found`);
  }
  const keeper = new LeaseKeeper(app.store, claim.lease, { ...options, leaseMs, pid });
  try {
    await keeper.start();
    return { ran: true, value: await fn(keeper) };
  } finally {
    await keeper.release("settled");
  }
}

/** The line shown when another process holds the task's lease. */
export function leasedMessage(lease: Lease, prefix: string): string {
  if (lease.ownerKind === "runner") {
    return `${lease.taskId} is running in the runner since ${lease.claimedAt}. See: ${prefix} runner logs --task ${lease.taskId}`;
  }
  const pid = lease.pid !== undefined ? ` (pid ${lease.pid})` : "";
  return `${lease.taskId} is running in another terminal${pid} since ${lease.claimedAt}. Wait for it to finish, or close that terminal and try again.`;
}

export type ContinueApp = LeaseApp & {
  store: TaskQueue & Pick<TaskStore, "get">;
  orchestrator: Pick<Orchestrator, "run">;
};

/**
 * Who continues a run (design 6.2), for `task`, `resume`, `answer`, and `plan`. A human wait is
 * handled here under the task lock with no lease (a wait takes no slot); the drive returns as
 * soon as the task is runnable. A runnable task then runs here under a lease, so it counts toward
 * the runner's capacity. Milestone 3 WP5 adds the hand-off to a live runner. Returns undefined,
 * after printing why, when another process holds the task.
 */
export async function continueRun(
  app: ContinueApp,
  io: Io,
  ref: { tenantId: string; taskId: string },
  options: LeaseKeeperOptions & { liveness?: LeaseLiveness } = {},
): Promise<TaskRecord | undefined> {
  let record = await app.store.get(ref.tenantId, ref.taskId);
  if (!record) throw new Error(`Task ${ref.taskId} not found`);
  if (!isRunnable(record.state)) {
    record = await app.orchestrator.run(ref.tenantId, ref.taskId, {
      shouldContinue: (r) => WAITING_STATES.has(r.state),
    });
    if (!isRunnable(record.state)) return record;
  }
  const result = await withLease(
    app,
    ref,
    (keeper) =>
      app.orchestrator.run(ref.tenantId, ref.taskId, { shouldContinue: () => !keeper.stop }),
    { log: io.err, ...options },
  );
  if (!result.ran) {
    io.err(leasedMessage(result.lease, commandPrefix(io.env)));
    return undefined;
  }
  return result.value;
}
