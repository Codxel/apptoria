import { hostname } from "node:os";
import { beforeBoot, isAlive, killTree } from "@apptoria/adapters";
import {
  type Lease,
  type LeaseOutcome,
  RUNNER_DEFAULTS,
  type TaskQueue,
  type TaskRecord,
  type TaskStore,
  WAITING_STATES,
} from "@apptoria/core";
import { isRunnable, type Orchestrator } from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";

/** The queue operations a lease keeper needs. */
export type LeaseQueue = Pick<TaskQueue, "adopt" | "heartbeat" | "release">;

export type LeaseKeeperOptions = {
  leaseMs?: number;
  heartbeatMs?: number;
  /** The process doing the work. Default this process. */
  pid?: number;
  /** One line for the log or the terminal. */
  log?: (line: string) => void;
  /** What a kill request does after the lease is released. Default: kill this process tree. */
  kill?: () => Promise<void>;
};

/**
 * Wraps a lease in the working process (design 5.3): adopts it, heartbeats it, and reacts to
 * what the heartbeat reports. `stop` turns true when the lease was released or reaped elsewhere
 * or a yield was requested, so `shouldContinue` stops the drive at the next step boundary.
 */
export class LeaseKeeper {
  stop = false;
  private timer: NodeJS.Timeout | undefined;
  private beating: Promise<void> | undefined;
  private released = false;
  private readonly leaseMs: number;
  private readonly heartbeatMs: number;
  private readonly pid: number;
  private readonly log: (line: string) => void;
  private readonly kill: () => Promise<void>;

  constructor(
    private readonly queue: LeaseQueue,
    readonly lease: Lease,
    options: LeaseKeeperOptions = {},
  ) {
    this.leaseMs = options.leaseMs ?? RUNNER_DEFAULTS.leaseSeconds * 1000;
    this.heartbeatMs = options.heartbeatMs ?? RUNNER_DEFAULTS.heartbeatSeconds * 1000;
    this.pid = options.pid ?? process.pid;
    this.log = options.log ?? (() => {});
    this.kill = options.kill ?? (() => killTree(process.pid));
  }

  /** Records the pid on the lease and starts the heartbeat. False when the lease is gone. */
  async start(): Promise<boolean> {
    if (!(await this.queue.adopt(this.lease.leaseId, this.pid))) {
      this.stop = true;
      return false;
    }
    this.timer = setInterval(() => {
      void this.beat();
    }, this.heartbeatMs);
    this.timer.unref();
    return true;
  }

  /** One heartbeat and its reaction. Never throws; overlapping calls share one beat. */
  beat(): Promise<void> {
    if (this.beating) return this.beating;
    this.beating = this.beatOnce().finally(() => {
      this.beating = undefined;
    });
    return this.beating;
  }

  private async beatOnce(): Promise<void> {
    if (this.released) return;
    let reply: { alive: boolean; request?: "yield" | "kill" };
    try {
      reply = await this.queue.heartbeat(this.lease.leaseId, this.leaseMs);
    } catch (error) {
      // A busy database: the next beat tries again, well before the lease expires.
      this.log(`Lease heartbeat for ${this.lease.taskId} failed: ${(error as Error).message}`);
      return;
    }
    if (!reply.alive) {
      if (!this.stop) {
        this.log(`The lease on ${this.lease.taskId} ended elsewhere; stopping after this step.`);
      }
      this.stop = true;
      this.released = true;
      this.halt();
      return;
    }
    if (reply.request === "yield") {
      if (!this.stop) this.log(`Asked to yield ${this.lease.taskId}; stopping after this step.`);
      this.stop = true;
    } else if (reply.request === "kill") {
      this.log(`Asked to stop ${this.lease.taskId} now.`);
      this.stop = true;
      await this.release("stopped");
      await this.kill();
    }
  }

  private halt(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Stops the heartbeat and ends the lease. Idempotent. */
  async release(outcome: LeaseOutcome, note?: string): Promise<{ abandonCount: number }> {
    this.halt();
    if (this.released) return { abandonCount: 0 };
    this.released = true;
    return this.queue.release(this.lease.leaseId, outcome, note);
  }
}

/** What decides whether a lease is dead, injectable for tests. */
export type LeaseLiveness = {
  host: string;
  now: Date;
  isAlive: (pid: number) => boolean;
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
export function leaseIsDead(lease: Lease, live: LeaseLiveness): boolean {
  const now = live.now.getTime();
  if (lease.host !== live.host) return Date.parse(lease.expiresAt) < now;
  if (lease.pid !== undefined && !live.isAlive(lease.pid)) return true;
  if (live.beforeBoot(lease.claimedAt, live.now)) return true;
  if (lease.pid === undefined && now - Date.parse(lease.claimedAt) > UNADOPTED_GRACE_MS) {
    return true;
  }
  return now - Date.parse(lease.expiresAt) > SAME_HOST_EXPIRY_GRACE_MS;
}

export function localLiveness(now = new Date()): LeaseLiveness {
  return { host: hostname(), now, isAlive, beforeBoot };
}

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
