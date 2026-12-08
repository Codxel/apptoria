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
  type RunnerRegistry,
  runnerIsDead,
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
  /** Where the live runner is found; without it every run is a foreground run. */
  runners?: Pick<RunnerRegistry, "live">;
};

/** `--foreground` and `--queue` (design 6.1); `slots` is the capacity shown with no runner. */
export type ContinueOptions = LeaseKeeperOptions & {
  liveness?: LeaseLiveness;
  foreground?: boolean;
  queue?: boolean;
  slots?: number;
};

/** Where `continueRun` left the task. */
export type ContinueResult =
  | { status: "ran"; record: TaskRecord }
  | { status: "queued"; record: TaskRecord }
  | { status: "refused"; lease: Lease };

/**
 * Who continues a run (design 6.2), for `task`, `resume`, `answer`, and `plan`. A human wait is
 * handled here under the task lock with no lease (a wait takes no slot); the drive returns as
 * soon as the task is runnable. A runnable task then goes to the runner when one is live (or
 * `--queue` asks for it), else it runs here under a lease, so it counts toward the runner's
 * capacity. A foreground run takes the task back from the runner, so a run the Operator
 * interrupts is not picked up behind their back. Refused, after printing why, when another
 * process holds the task.
 */
export async function continueRun(
  app: ContinueApp,
  io: Io,
  ref: { tenantId: string; taskId: string },
  options: ContinueOptions = {},
): Promise<ContinueResult> {
  const { foreground, queue, slots, ...keeperOptions } = options;
  const prefix = commandPrefix(io.env);
  let record = await app.store.get(ref.tenantId, ref.taskId);
  if (!record) throw new Error(`Task ${ref.taskId} not found`);
  if (!isRunnable(record.state)) {
    record = await app.orchestrator.run(ref.tenantId, ref.taskId, {
      shouldContinue: (r) => WAITING_STATES.has(r.state),
    });
    if (!isRunnable(record.state)) return { status: "ran", record };
  }
  const liveness = options.liveness ?? localLiveness();
  const runner =
    foreground || !app.runners
      ? undefined
      : await app.runners.live(ref.tenantId, (r) => runnerIsDead(r, liveness));
  if (!foreground && (runner || queue)) {
    await app.store.reap(ref.tenantId, (l) => l.taskId === ref.taskId && leaseIsDead(l, liveness));
    const held = (await app.store.liveLeases(ref.tenantId)).find((l) => l.taskId === ref.taskId);
    if (held?.ownerKind === "runner" && runner) {
      // The decision just made the task runnable and the runner claimed it first: handed off.
      io.out(`${ref.taskId} is already running in the runner`);
      io.out(`Follow it: ${prefix} runner logs --task ${ref.taskId}, or ${prefix} status`);
      return {
        status: "queued",
        record: (await app.store.get(ref.tenantId, ref.taskId)) ?? record,
      };
    }
    if (held) {
      io.err(leasedMessage(held, prefix));
      return { status: "refused", lease: held };
    }
    await app.store.enqueue(ref.tenantId, ref.taskId);
    const inUse = await app.store.activeCount(ref.tenantId);
    const capacity = runner?.slots ?? slots;
    const of = capacity !== undefined ? ` of ${capacity}` : "";
    io.out(`${ref.taskId} is queued for the runner (${inUse}${of} slots in use)`);
    if (runner) {
      io.out(`Follow it: ${prefix} runner logs --task ${ref.taskId}, or ${prefix} status`);
    } else {
      io.out(`The runner is not running. Start it with: ${prefix} runner start`);
    }
    return { status: "queued", record: (await app.store.get(ref.tenantId, ref.taskId)) ?? record };
  }
  const result = await withLease(
    app,
    ref,
    async (keeper) => {
      // Taken back from the runner only once this process holds the task.
      await app.store.hold(ref.tenantId, ref.taskId);
      return app.orchestrator.run(ref.tenantId, ref.taskId, {
        shouldContinue: () => !keeper.stop,
      });
    },
    { log: io.err, ...keeperOptions, liveness },
  );
  if (!result.ran) {
    io.err(leasedMessage(result.lease, prefix));
    return { status: "refused", lease: result.lease };
  }
  return { status: "ran", record: result.value };
}
