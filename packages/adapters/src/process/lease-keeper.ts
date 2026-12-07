import { type Lease, type LeaseOutcome, RUNNER_DEFAULTS, type TaskQueue } from "@apptoria/core";
import { killTree } from "./local-command-runner.js";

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

  /** Stops the heartbeat without ending the lease (a crashing worker leaves it to the supervisor). */
  halt(): void {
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
