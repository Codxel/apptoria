import type {
  Claim,
  Clock,
  Liveness,
  NewTask,
  RunningTask,
  TaskRecord,
  TaskRunner,
  TaskState,
  WorkerExit,
} from "@apptoria/core";
import { SqliteRunnerRegistry, SqliteTaskStore } from "../../adapters/src/index.js";
import {
  type LoopDeps,
  type LoopState,
  newLoopState,
  type RunnerSettings,
  runnerTick,
  type TickOptions,
} from "../src/index.js";
import { RecordingNotifier } from "./helpers.js";

/** A clock tests move by hand: `sleep` resolves when `advance` passes its deadline. */
export class FakeClock implements Clock {
  private sleepers: { until: number; resolve: () => void }[] = [];

  constructor(private time: number = Date.UTC(2026, 11, 7, 9, 0, 0)) {}

  now(): Date {
    return new Date(this.time);
  }

  sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.sleepers.push({ until: this.time + Math.max(0, ms), resolve });
    });
  }

  advance(ms: number): void {
    this.time += ms;
    const due = this.sleepers.filter((s) => s.until <= this.time);
    this.sleepers = this.sleepers.filter((s) => s.until > this.time);
    for (const s of due) s.resolve();
  }

  startOfLocalDay(d: Date): Date {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate());
  }
}

type FakeWorker = {
  claim: Claim;
  pid: number;
  killed: boolean;
  finish(exit: WorkerExit): void;
};

/** A `TaskRunner` that records starts and exits only when the test says so. */
export class FakeTaskRunner implements TaskRunner {
  readonly started: FakeWorker[] = [];
  private nextPid = 5000;

  start(claim: Claim): RunningTask {
    let finish: (exit: WorkerExit) => void = () => {};
    const exit = new Promise<WorkerExit>((resolve) => {
      finish = resolve;
    });
    const worker: FakeWorker = { claim, pid: this.nextPid++, killed: false, finish };
    this.started.push(worker);
    return {
      pid: worker.pid,
      exit,
      kill: async () => {
        worker.killed = true;
        finish({ kind: "crashed", detail: "killed" });
      },
    };
  }

  /** The worker of a task, latest start first. */
  worker(taskId: string): FakeWorker {
    const found = [...this.started].reverse().find((w) => w.claim.lease.taskId === taskId);
    if (!found) throw new Error(`No worker started for ${taskId}`);
    return found;
  }
}

/** A stand-in for `Orchestrator.blockByFactory` that moves the task in the store. */
function blocker(store: SqliteTaskStore) {
  const calls: { taskId: string; note: string }[] = [];
  return {
    calls,
    blockByFactory: async (tenantId: string, taskId: string, note: string) => {
      calls.push({ taskId, note });
      const record = (await store.get(tenantId, taskId)) as TaskRecord;
      return (await store.transition(tenantId, taskId, record.state, "blocked", note)) ?? record;
    },
  };
}

export type RunnerHarness = {
  clock: FakeClock;
  store: SqliteTaskStore;
  registry: SqliteRunnerRegistry;
  runner: FakeTaskRunner;
  notifier: RecordingNotifier;
  blocks: { taskId: string; note: string }[];
  deps: LoopDeps;
  state: LoopState;
  logs: string[];
  /** pids the fake machine reports alive (the fake workers' pids are alive until they exit). */
  alive: Set<number>;
  /** When this machine booted, for the boot-time rule. */
  bootAt: number;
  /** Creates a task, moves it to `state`, and hands it to the runner unless `manual`. */
  task(
    state?: TaskState,
    extra?: { manual?: boolean; priority?: NewTask["priority"] },
  ): Promise<string>;
  tick(options?: TickOptions): ReturnType<typeof runnerTick>;
  close(): Promise<void>;
};

export const HARNESS_SETTINGS: RunnerSettings = {
  pollMs: 2000,
  leaseMs: 90_000,
  heartbeatMs: 20_000,
  slots: 3,
  maxAbandons: 2,
  killGraceMs: 10_000,
  crashRetryMs: 60_000,
  runnerDeadSeconds: 20,
};

/** In-memory SQLite with the fake clock and the loop's dependencies (design 13). */
export async function makeRunnerHarness(
  options: { settings?: Partial<RunnerSettings> } = {},
): Promise<RunnerHarness> {
  const clock = new FakeClock();
  const now = () => clock.now();
  const store = new SqliteTaskStore({ path: ":memory:", now });
  const registry = new SqliteRunnerRegistry({ path: ":memory:", now });
  const runner = new FakeTaskRunner();
  const notifier = new RecordingNotifier();
  const block = blocker(store);
  const alive = new Set<number>();
  const logs: string[] = [];
  const harness: RunnerHarness = {
    clock,
    store,
    registry,
    runner,
    notifier,
    blocks: block.calls,
    logs,
    alive,
    bootAt: clock.now().getTime() - 3600_000,
    state: newLoopState(),
    deps: undefined as unknown as LoopDeps,
    task: async (state = "queued", extra = {}) => {
      const { task } = await store.create({
        tenantId: "local",
        projectId: "demo",
        source: "manual",
        kind: "feature",
        title: "A task",
        description: "",
        attachments: [],
        priority: extra.priority ?? "normal",
        requestedBy: "operator",
        budgetUsd: 10,
        previews: { mode: "off" },
        language: "en",
      });
      if (state !== "queued") await store.transition("local", task.id, "queued", state);
      if (!extra.manual) await store.enqueue("local", task.id);
      clock.advance(1);
      return task.id;
    },
    tick: (tickOptions) => runnerTick(harness.deps, harness.state, tickOptions),
    close: async () => {
      await store.close();
      await registry.close();
    },
  };
  const liveness = (at: Date): Liveness => ({
    host: "pc",
    now: at,
    isAlive: (pid) => alive.has(pid),
    beforeBoot: (time) => Date.parse(time) < harness.bootAt,
  });
  harness.deps = {
    tenantId: "local",
    runnerId: "r1",
    host: "pc",
    queue: store,
    store,
    registry,
    runner: {
      start: (claim) => {
        const task = runner.start(claim);
        // A worker adopts its lease with its own pid, as `apptoria worker` does.
        if (task.pid !== undefined) {
          alive.add(task.pid);
          void store.adopt(claim.lease.leaseId, task.pid);
          const pid = task.pid;
          void task.exit.then(() => alive.delete(pid));
        }
        return task;
      },
    },
    notifier,
    clock,
    orchestrator: block,
    settings: { ...HARNESS_SETTINGS, ...options.settings },
    liveness,
    hints: (record) => [`Next: factory next ${record.task.id}`],
    log: (line) => logs.push(line),
  };
  await registry.register(
    { runnerId: "r1", tenantId: "local", host: "pc", pid: 1, build: "test", slots: 3 },
    () => true,
  );
  return harness;
}
