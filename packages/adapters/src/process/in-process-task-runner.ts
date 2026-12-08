import type {
  Claim,
  RunningTask,
  TaskRecord,
  TaskRunner,
  TaskState,
  WorkerExit,
} from "@apptoria/core";
import { LeaseKeeper, type LeaseQueue } from "./lease-keeper.js";

export type InProcessTaskRunnerOptions = {
  queue: LeaseQueue;
  /** `Orchestrator.run`; adapters do not depend on the orchestrator, so it is passed in. */
  run: (
    tenantId: string,
    taskId: string,
    options: { shouldContinue: (record: TaskRecord) => boolean },
  ) => Promise<TaskRecord>;
  /** `isRunnable` of the orchestrator: a yield leaves the task in a runnable state. */
  isRunnable: (state: TaskState) => boolean;
  leaseMs?: number;
  heartbeatMs?: number;
  log?: (line: string) => void;
};

/** The orchestrator throws `TaskLockedError` when another process holds the task lock. */
function isTaskLocked(error: unknown): boolean {
  return error instanceof Error && error.name === "TaskLockedError";
}

/**
 * A `TaskRunner` that drives the task in this process (design 4.2), with the same lease keeper
 * and exit rules as `apptoria worker` (design 5.4). Used by the loop tests and usable by a
 * one-slot container worker. `kill()` cannot stop a step in flight here: it ends the lease and
 * stops the drive at the next step boundary.
 */
export class InProcessTaskRunner implements TaskRunner {
  constructor(private readonly options: InProcessTaskRunnerOptions) {}

  start(claim: Claim): RunningTask {
    const { lease } = claim;
    const keeper = new LeaseKeeper(this.options.queue, lease, {
      ...(this.options.leaseMs !== undefined ? { leaseMs: this.options.leaseMs } : {}),
      ...(this.options.heartbeatMs !== undefined ? { heartbeatMs: this.options.heartbeatMs } : {}),
      ...(this.options.log ? { log: this.options.log } : {}),
      kill: async () => {},
    });
    const exit = this.work(keeper, lease.tenantId, lease.taskId);
    return {
      pid: process.pid,
      exit,
      kill: async () => {
        keeper.stop = true;
        await keeper.release("stopped");
      },
    };
  }

  private async work(keeper: LeaseKeeper, tenantId: string, taskId: string): Promise<WorkerExit> {
    try {
      if (!(await keeper.start())) return { kind: "lease_invalid" };
      let record: TaskRecord;
      try {
        record = await this.options.run(tenantId, taskId, { shouldContinue: () => !keeper.stop });
      } catch (error) {
        if (isTaskLocked(error)) {
          await keeper.release("locked");
          return { kind: "locked" };
        }
        keeper.halt();
        return { kind: "crashed", detail: error instanceof Error ? error.message : String(error) };
      }
      if (keeper.stop && this.options.isRunnable(record.state)) {
        await keeper.release("yielded");
        return { kind: "yielded" };
      }
      await keeper.release("settled");
      return { kind: "settled" };
    } catch (error) {
      keeper.halt();
      return { kind: "crashed", detail: error instanceof Error ? error.message : String(error) };
    }
  }
}
