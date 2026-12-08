import { SqliteTaskStore } from "@apptoria/adapters";
import type { Lease, NewTask, RunnerInfo, TaskRecord, TaskState } from "@apptoria/core";
import type { DriveOptions } from "@apptoria/orchestrator";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  continueRun,
  LeaseKeeper,
  type LeaseLiveness,
  type LeaseQueue,
  leasedMessage,
  leaseIsDead,
  withLease,
} from "../src/lease.js";

const NOW = new Date("2026-12-07T12:00:00.000Z");

function lease(overrides: Partial<Lease> = {}): Lease {
  return {
    leaseId: "l1",
    tenantId: "local",
    taskId: "T-0001",
    ownerKind: "runner",
    host: "pc",
    pid: 100,
    stateAtClaim: "building",
    claimedAt: "2026-12-07T11:59:00.000Z",
    heartbeatAt: "2026-12-07T11:59:50.000Z",
    expiresAt: "2026-12-07T12:01:20.000Z",
    ...overrides,
  };
}

function liveness(overrides: Partial<LeaseLiveness> = {}): LeaseLiveness {
  return {
    host: "pc",
    now: NOW,
    isAlive: () => true,
    beforeBoot: () => false,
    ...overrides,
  };
}

describe("leaseIsDead (design 5.6)", () => {
  it("same host: a live, adopted, unexpired lease is alive", () => {
    expect(leaseIsDead(lease(), liveness())).toBe(false);
  });

  it("same host: dead pid, claimed before boot, never adopted after 30 s", () => {
    expect(leaseIsDead(lease(), liveness({ isAlive: () => false }))).toBe(true);
    expect(leaseIsDead(lease(), liveness({ beforeBoot: () => true }))).toBe(true);
    const { pid: _pid, ...unadopted } = lease();
    expect(leaseIsDead({ ...unadopted, claimedAt: "2026-12-07T11:59:40.000Z" }, liveness())).toBe(
      false,
    );
    expect(leaseIsDead({ ...unadopted, claimedAt: "2026-12-07T11:59:20.000Z" }, liveness())).toBe(
      true,
    );
  });

  it("same host: a live pid with a late heartbeat gets 10 minutes of grace", () => {
    expect(leaseIsDead(lease({ expiresAt: "2026-12-07T11:55:00.000Z" }), liveness())).toBe(false);
    expect(leaseIsDead(lease({ expiresAt: "2026-12-07T11:49:00.000Z" }), liveness())).toBe(true);
  });

  it("another host: dead when expired, whatever the local pids say", () => {
    const remote = lease({ host: "container-7" });
    expect(leaseIsDead(remote, liveness({ isAlive: () => false }))).toBe(false);
    expect(leaseIsDead({ ...remote, expiresAt: "2026-12-07T11:59:59.000Z" }, liveness())).toBe(
      true,
    );
  });
});

class FakeQueue implements LeaseQueue {
  replies: { alive: boolean; request?: "yield" | "kill" }[] = [];
  adopted: [string, number][] = [];
  released: [string, string, string | undefined][] = [];
  failNext = false;
  adoptResult = true;
  async adopt(leaseId: string, pid: number) {
    this.adopted.push([leaseId, pid]);
    return this.adoptResult;
  }
  async heartbeat() {
    if (this.failNext) {
      this.failNext = false;
      throw new Error("database is locked");
    }
    return this.replies.shift() ?? { alive: true };
  }
  async release(leaseId: string, outcome: string, note?: string) {
    this.released.push([leaseId, outcome, note]);
    return { abandonCount: 0 };
  }
}

describe("LeaseKeeper", () => {
  it("adopts the lease with the pid and keeps going on a plain heartbeat", async () => {
    const queue = new FakeQueue();
    const keeper = new LeaseKeeper(queue, lease(), { pid: 321, heartbeatMs: 60_000 });
    expect(await keeper.start()).toBe(true);
    expect(queue.adopted).toEqual([["l1", 321]]);
    await keeper.beat();
    expect(keeper.stop).toBe(false);
    await keeper.release("settled");
    await keeper.release("settled");
    expect(queue.released).toEqual([["l1", "settled", undefined]]);
  });

  it("reports a lease that is already gone", async () => {
    const queue = new FakeQueue();
    queue.adoptResult = false;
    const keeper = new LeaseKeeper(queue, lease());
    expect(await keeper.start()).toBe(false);
    expect(keeper.stop).toBe(true);
  });

  it("stops at the next boundary on a yield request or a lost lease", async () => {
    const queue = new FakeQueue();
    const lines: string[] = [];
    const keeper = new LeaseKeeper(queue, lease(), {
      heartbeatMs: 60_000,
      log: (l) => lines.push(l),
    });
    await keeper.start();
    queue.replies.push({ alive: true, request: "yield" });
    await keeper.beat();
    expect(keeper.stop).toBe(true);

    const lost = new LeaseKeeper(queue, lease({ leaseId: "l2" }), { heartbeatMs: 60_000 });
    await lost.start();
    queue.replies.push({ alive: false });
    await lost.beat();
    expect(lost.stop).toBe(true);
    // A lease released elsewhere is not released again.
    await lost.release("settled");
    expect(queue.released.map((r) => r[0])).not.toContain("l2");
    expect(lines.join("\n")).toContain("yield");
    await keeper.release("settled");
  });

  it("on a kill request releases as stopped, then kills", async () => {
    const queue = new FakeQueue();
    const kill = vi.fn(async () => {});
    const keeper = new LeaseKeeper(queue, lease(), { heartbeatMs: 60_000, kill });
    await keeper.start();
    queue.replies.push({ alive: true, request: "kill" });
    await keeper.beat();
    expect(queue.released).toEqual([["l1", "stopped", undefined]]);
    expect(kill).toHaveBeenCalledOnce();
    await keeper.release("settled");
    expect(queue.released).toHaveLength(1);
  });

  it("survives a failed heartbeat", async () => {
    const queue = new FakeQueue();
    const keeper = new LeaseKeeper(queue, lease(), { heartbeatMs: 60_000 });
    await keeper.start();
    queue.failNext = true;
    await keeper.beat();
    expect(keeper.stop).toBe(false);
    await keeper.release("settled");
  });

  it("heartbeats on its own timer", async () => {
    vi.useFakeTimers();
    try {
      const queue = new FakeQueue();
      const beats = vi.spyOn(queue, "heartbeat");
      const keeper = new LeaseKeeper(queue, lease(), { heartbeatMs: 1000 });
      await keeper.start();
      await vi.advanceTimersByTimeAsync(3500);
      expect(beats).toHaveBeenCalledTimes(3);
      await keeper.release("settled");
      await vi.advanceTimersByTimeAsync(3000);
      expect(beats).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });
});

function newTask(): NewTask {
  return {
    tenantId: "local",
    projectId: "demo",
    source: "manual",
    kind: "feature",
    title: "Add a health endpoint",
    description: "",
    attachments: [],
    priority: "normal",
    requestedBy: "operator",
    budgetUsd: 10,
    previews: { mode: "off" },
    language: "en",
  };
}

describe("withLease and continueRun", () => {
  let store: SqliteTaskStore;
  const live = liveness({ now: new Date() });

  beforeEach(() => {
    store = new SqliteTaskStore({ path: ":memory:" });
  });
  afterEach(async () => {
    await store.close();
  });

  it("holds a cli lease while the function runs and releases it as settled", async () => {
    const { task } = await store.create(newTask());
    const ref = { tenantId: "local", taskId: task.id };
    const result = await withLease(
      { store },
      ref,
      async (keeper) => {
        const leases = await store.liveLeases("local");
        expect(leases).toEqual([
          expect.objectContaining({ ownerKind: "cli", host: "pc", pid: 4242, taskId: task.id }),
        ]);
        expect(keeper.lease.leaseId).toBe(leases[0]?.leaseId);
        return "ran";
      },
      { liveness: live, pid: 4242 },
    );
    expect(result).toEqual({ ran: true, value: "ran" });
    expect(await store.activeCount("local")).toBe(0);
  });

  it("releases the lease when the function throws", async () => {
    const { task } = await store.create(newTask());
    await expect(
      withLease(
        { store },
        { tenantId: "local", taskId: task.id },
        async () => {
          throw new Error("boom");
        },
        { liveness: live },
      ),
    ).rejects.toThrow("boom");
    expect(await store.activeCount("local")).toBe(0);
  });

  it("refuses while another live process holds the task, and reaps a dead holder first", async () => {
    const { task } = await store.create(newTask());
    const ref = { tenantId: "local", taskId: task.id };
    const held = await store.claimTask({
      ...ref,
      owner: { kind: "runner", runnerId: "r1", host: "pc", pid: 999 },
      leaseMs: 90_000,
    });
    const fn = vi.fn(async () => "ran");
    const refused = await withLease({ store }, ref, fn, { liveness: live });
    expect(refused).toEqual({ ran: false, lease: "lease" in held ? held.lease : undefined });
    expect(fn).not.toHaveBeenCalled();

    const dead = liveness({ now: new Date(), isAlive: (pid) => pid !== 999 });
    expect(await withLease({ store }, ref, fn, { liveness: dead })).toEqual({
      ran: true,
      value: "ran",
    });
    expect(await store.abandonCount("local", task.id)).toBe(0);
  });

  it("continueRun handles a wait without a lease, then runs the rest under one", async () => {
    const { task } = await store.create(newTask());
    await store.transition("local", task.id, "queued", "analyzing");
    await store.transition("local", task.id, "analyzing", "awaiting_answers");
    const calls: { state: TaskState; leases: number; waitsOnly: boolean }[] = [];
    const orchestrator = {
      run: async (tenantId: string, taskId: string, options?: DriveOptions) => {
        const record = (await store.get(tenantId, taskId)) as TaskRecord;
        const waitsOnly = options?.shouldContinue
          ? !(await options.shouldContinue({ ...record, state: "analyzing" }))
          : false;
        calls.push({ state: record.state, leases: await store.activeCount(tenantId), waitsOnly });
        const next: Record<string, TaskState> = {
          awaiting_answers: "analyzing",
          analyzing: "risk",
        };
        const to = next[record.state] as TaskState;
        return (await store.transition(tenantId, taskId, record.state, to)) as TaskRecord;
      },
    };
    const err: string[] = [];
    const io = {
      out: () => {},
      err: (l: string) => err.push(l),
      env: {},
      homeDir: "/x",
      factoryRoot: "/x",
    };
    const record = await continueRun(
      { store, orchestrator },
      io,
      {
        tenantId: "local",
        taskId: task.id,
      },
      { liveness: live },
    );
    expect(record).toMatchObject({ status: "ran", record: { state: "risk" } });
    expect(calls).toEqual([
      { state: "awaiting_answers", leases: 0, waitsOnly: true },
      { state: "analyzing", leases: 1, waitsOnly: false },
    ]);
    expect(await store.activeCount("local")).toBe(0);
    expect(err).toEqual([]);
  });

  it("continueRun stops at a wait that stays unanswered, and refuses a leased task", async () => {
    const { task } = await store.create(newTask());
    const ref = { tenantId: "local", taskId: task.id };
    await store.transition("local", task.id, "queued", "blocked");
    const run = vi.fn(
      async (tenantId: string, taskId: string) => (await store.get(tenantId, taskId)) as TaskRecord,
    );
    const err: string[] = [];
    const io = {
      out: () => {},
      err: (l: string) => err.push(l),
      env: {},
      homeDir: "/x",
      factoryRoot: "/x",
    };
    const parked = await continueRun({ store, orchestrator: { run } }, io, ref, { liveness: live });
    expect(parked).toMatchObject({ status: "ran", record: { state: "blocked" } });
    expect(run).toHaveBeenCalledOnce();
    expect(await store.activeCount("local")).toBe(0);

    await store.transition("local", task.id, "blocked", "building");
    await store.claimTask({
      ...ref,
      owner: { kind: "runner", runnerId: "r1", host: "pc", pid: process.pid },
      leaseMs: 90_000,
    });
    expect(
      await continueRun({ store, orchestrator: { run } }, io, ref, { liveness: live }),
    ).toMatchObject({ status: "refused" });
    expect(err.join("\n")).toMatch(
      new RegExp(
        `^${task.id} is running in the runner since .+\\. See: apptoria runner logs --task ${task.id}$`,
      ),
    );
    expect(run).toHaveBeenCalledOnce();
  });

  const runnerRow: RunnerInfo = {
    runnerId: "r1",
    tenantId: "local",
    host: "pc",
    pid: 4312,
    build: "b",
    slots: 3,
    startedAt: new Date().toISOString(),
    heartbeatAt: new Date().toISOString(),
  };

  function lines() {
    const out: string[] = [];
    const err: string[] = [];
    const io = {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      env: {},
      homeDir: "/x",
      factoryRoot: "/x",
    };
    return { out, err, io };
  }

  it("continueRun hands a runnable task to a live runner and runs nothing here", async () => {
    const { task } = await store.create(newTask());
    const ref = { tenantId: "local", taskId: task.id };
    const run = vi.fn(
      async (tenantId: string, taskId: string) => (await store.get(tenantId, taskId)) as TaskRecord,
    );
    const runners = { live: vi.fn(async () => runnerRow) };
    const t = lines();
    const result = await continueRun({ store, orchestrator: { run }, runners }, t.io, ref, {
      liveness: live,
    });
    expect(result).toMatchObject({ status: "queued", record: { dispatch: "runner" } });
    expect(run).not.toHaveBeenCalled();
    expect(t.out).toEqual([
      `${task.id} is queued for the runner (0 of 3 slots in use)`,
      `Follow it: apptoria runner logs --task ${task.id}, or apptoria status`,
    ]);

    // --foreground runs here and takes the task back from the runner.
    const f = lines();
    const ran = await continueRun({ store, orchestrator: { run }, runners }, f.io, ref, {
      liveness: live,
      foreground: true,
    });
    expect(ran).toMatchObject({ status: "ran", record: { dispatch: "manual" } });
    expect(run).toHaveBeenCalledOnce();
  });

  it("continueRun reports a hand-off when the live runner already claimed the task", async () => {
    const { task } = await store.create(newTask());
    const ref = { tenantId: "local", taskId: task.id };
    const run = vi.fn(
      async (tenantId: string, taskId: string) => (await store.get(tenantId, taskId)) as TaskRecord,
    );
    await store.claimTask({
      ...ref,
      owner: { kind: "runner", runnerId: "r1", host: "pc", pid: process.pid },
      leaseMs: 90_000,
    });
    const runners = { live: vi.fn(async () => runnerRow) };
    const t = lines();
    const result = await continueRun({ store, orchestrator: { run }, runners }, t.io, ref, {
      liveness: live,
    });
    expect(result).toMatchObject({ status: "queued" });
    expect(run).not.toHaveBeenCalled();
    expect(t.out).toEqual([
      `${task.id} is already running in the runner`,
      `Follow it: apptoria runner logs --task ${task.id}, or apptoria status`,
    ]);
  });

  it("continueRun with --queue and no runner queues and says how to start it", async () => {
    const { task } = await store.create(newTask());
    const run = vi.fn();
    const runners = { live: async () => undefined };
    const t = lines();
    const result = await continueRun(
      { store, orchestrator: { run }, runners },
      t.io,
      { tenantId: "local", taskId: task.id },
      { liveness: live, queue: true, slots: 3 },
    );
    expect(result.status).toBe("queued");
    expect(run).not.toHaveBeenCalled();
    expect(t.out).toEqual([
      `${task.id} is queued for the runner (0 of 3 slots in use)`,
      "The runner is not running. Start it with: apptoria runner start",
    ]);
  });

  it("continueRun handles a wait here before the hand-off, and refuses a task another process runs", async () => {
    const { task } = await store.create(newTask());
    const ref = { tenantId: "local", taskId: task.id };
    await store.transition("local", task.id, "queued", "analyzing");
    await store.transition("local", task.id, "analyzing", "awaiting_answers");
    const run = vi.fn(async (tenantId: string, taskId: string) => {
      const leases = await store.activeCount(tenantId);
      expect(leases).toBe(0);
      return (await store.transition(
        tenantId,
        taskId,
        "awaiting_answers",
        "analyzing",
      )) as TaskRecord;
    });
    const runners = { live: async () => runnerRow };
    const t = lines();
    const result = await continueRun({ store, orchestrator: { run }, runners }, t.io, ref, {
      liveness: live,
    });
    expect(result).toMatchObject({ status: "queued", record: { state: "analyzing" } });
    expect(run).toHaveBeenCalledOnce();

    await store.claimTask({
      ...ref,
      owner: { kind: "cli", host: "pc", pid: process.pid },
      leaseMs: 90_000,
    });
    const busy = lines();
    expect(
      (
        await continueRun({ store, orchestrator: { run }, runners }, busy.io, ref, {
          liveness: live,
        })
      ).status,
    ).toBe("refused");
    expect(busy.err.join("\n")).toContain("is running in another terminal");
  });

  it("names another terminal for a cli lease", () => {
    expect(leasedMessage(lease({ ownerKind: "cli", pid: 77 }), "apptoria")).toContain(
      "is running in another terminal (pid 77) since",
    );
  });
});
