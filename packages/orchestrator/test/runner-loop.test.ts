import type { TaskState } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runLoop } from "../src/index.js";
import { makeRunnerHarness, type RunnerHarness } from "./runner-helpers.js";

let h: RunnerHarness;

beforeEach(async () => {
  h = await makeRunnerHarness();
});

afterEach(async () => {
  await h.close();
});

const active = () => h.store.activeCount("local");
const record = async (id: string) => {
  const r = await h.store.get("local", id);
  if (!r) throw new Error(`no ${id}`);
  return r;
};
const abandons = (id: string) => h.store.abandonCount("local", id);

/** Ticks `n` times, moving the clock by the poll interval between ticks. */
async function ticks(n: number) {
  for (let i = 0; i < n; i++) {
    await h.tick();
    h.clock.advance(2000);
  }
}

describe("runner loop: capacity (R3)", () => {
  it("fills three slots one claim per tick, keeps the fourth waiting, refills a freed slot", async () => {
    const ids = [await h.task(), await h.task(), await h.task(), await h.task()];
    await h.tick();
    expect(h.runner.started.map((w) => w.claim.lease.taskId)).toEqual([ids[0]]);
    await ticks(4);
    expect(h.runner.started.map((w) => w.claim.lease.taskId)).toEqual(ids.slice(0, 3));
    expect(await active()).toBe(3);

    // The first worker settles at a waiting state; its slot goes to the fourth task.
    await h.store.transition("local", ids[0] as string, "queued", "awaiting_answers");
    h.runner.worker(ids[0] as string).finish({ kind: "settled" });
    await h.tick();
    expect(h.runner.started.map((w) => w.claim.lease.taskId)).toEqual(ids);
    expect(await active()).toBe(3);
  });

  it("tasks at human_review and every human wait hold no slot", async () => {
    const parked: TaskState[] = [
      "human_review",
      "awaiting_answers",
      "plan_review",
      "blocked",
      "human_review",
    ];
    for (const state of parked) await h.task(state);
    const running = [await h.task(), await h.task("building"), await h.task("reviewing")];
    await ticks(6);
    expect(h.runner.started.map((w) => w.claim.lease.taskId).sort()).toEqual([...running].sort());
    expect(await active()).toBe(3);
  });

  it("never claims a manual task", async () => {
    await h.task("queued", { manual: true });
    await ticks(2);
    expect(h.runner.started).toHaveLength(0);
  });
});

describe("runner loop: exits (R4)", () => {
  it("a settle at a waiting state sends exactly one notice with the hint", async () => {
    const id = await h.task();
    await h.tick();
    await h.store.transition("local", id, "queued", "awaiting_answers", "2 questions");
    h.runner.worker(id).finish({ kind: "settled" });
    await ticks(3);
    expect(h.notifier.notices).toEqual([
      {
        taskId: id,
        level: "info",
        message: `${id} is awaiting_answers: 2 questions Next: factory next ${id}`,
      },
    ]);
    expect(await active()).toBe(0);
  });

  it("a settle that leaves the task blocked or runnable sends nothing", async () => {
    const a = await h.task();
    const b = await h.task();
    await ticks(2);
    await h.store.transition("local", a, "queued", "blocked", "budget");
    h.runner.worker(a).finish({ kind: "settled" });
    h.runner.worker(b).finish({ kind: "settled" });
    await h.tick();
    expect(h.notifier.notices).toEqual([]);
  });

  it("a crash defers the task; the second crash in a row blocks it with the note", async () => {
    const id = await h.task("building");
    await h.tick();
    h.runner.worker(id).finish({ kind: "crashed", detail: "Error: disk full" });
    await h.tick();
    expect(await abandons(id)).toBe(1);
    const deferred = await record(id);
    expect(deferred.notBefore).toBe(new Date(h.clock.now().getTime() + 60_000).toISOString());
    expect(deferred.waitReason).toBe("the last run stopped unexpectedly");
    expect(h.runner.started).toHaveLength(1);

    // Not claimed again before the retry time, then claimed.
    h.clock.advance(30_000);
    await h.tick();
    expect(h.runner.started).toHaveLength(1);
    h.clock.advance(31_000);
    await h.tick();
    expect(h.runner.started).toHaveLength(2);

    h.runner.worker(id).finish({ kind: "crashed", detail: "Error: disk full" });
    await h.tick();
    expect(await abandons(id)).toBe(2);
    expect(h.blocks).toEqual([
      {
        taskId: id,
        note: `The run stopped unexpectedly 2 times in a row while building: Error: disk full. See runner/tasks/${id}.log, then resume.`,
      },
    ]);
    expect((await record(id)).state).toBe("blocked");
  });

  it("a settle resets the abandon count", async () => {
    const id = await h.task("building");
    await h.tick();
    h.runner.worker(id).finish({ kind: "crashed", detail: "boom" });
    await h.tick();
    h.clock.advance(61_000);
    await h.tick();
    h.runner.worker(id).finish({ kind: "settled" });
    await h.tick();
    expect(await abandons(id)).toBe(0);
  });

  it("locked defers 60 seconds; yielded is claimed again at once", async () => {
    const locked = await h.task();
    await h.tick();
    h.runner.worker(locked).finish({ kind: "locked" });
    await h.tick();
    expect((await record(locked)).waitReason).toBe("another process holds the task lock");
    expect(await abandons(locked)).toBe(0);

    const yielded = await h.task("building");
    await h.tick();
    expect(h.runner.started.map((w) => w.claim.lease.taskId)).toEqual([locked, yielded]);
    h.runner.worker(yielded).finish({ kind: "yielded" });
    await h.tick();
    expect(h.runner.started.map((w) => w.claim.lease.taskId)).toEqual([locked, yielded, yielded]);
    expect(await abandons(yielded)).toBe(0);
  });
});

describe("runner loop: recovery (R5)", () => {
  /** A lease taken by a runner that is gone, adopted by a worker pid that is not running. */
  async function orphan(state: TaskState = "building", pid = 999) {
    const id = await h.task(state);
    const claim = await h.store.claimTask({
      tenantId: "local",
      taskId: id,
      owner: { kind: "runner", runnerId: "r0", host: "pc" },
      leaseMs: 90_000,
    });
    if ("refused" in claim) throw new Error("refused");
    await h.store.adopt(claim.lease.leaseId, pid);
    return id;
  }

  it("reaps a dead runner's leases on the first tick and claims the tasks again", async () => {
    h = await reopen({ crashRetryMs: 0 });
    const a = await orphan();
    const b = await orphan("reviewing");
    await h.tick();
    expect(await abandons(a)).toBe(1);
    expect(h.runner.started.map((w) => w.claim.lease.taskId)).toEqual([a]);
    await h.tick();
    expect(h.runner.started.map((w) => w.claim.lease.taskId)).toEqual([a, b]);
  });

  it("defers a reaped task by the crash retry delay", async () => {
    const id = await orphan();
    await h.tick();
    expect((await record(id)).notBefore).toBeDefined();
    expect(h.runner.started).toHaveLength(0);
  });

  it("counts a live foreign lease toward capacity and leaves it alone", async () => {
    h.alive.add(777);
    const foreign = await orphan("building", 777);
    const remote = await h.task("building");
    const claim = await h.store.claimTask({
      tenantId: "local",
      taskId: remote,
      owner: { kind: "runner", runnerId: "r9", host: "container-1" },
      leaseMs: 90_000,
    });
    expect("refused" in claim).toBe(false);
    const queued = [await h.task(), await h.task()];
    await ticks(4);
    expect(await active()).toBe(3);
    expect(h.runner.started.map((w) => w.claim.lease.taskId)).toEqual([queued[0]]);
    expect((await h.store.liveLeases("local")).map((l) => l.taskId)).toContain(foreign);
  });

  it("skips one reap after a long gap between ticks", async () => {
    await h.tick();
    const id = await orphan();
    h.clock.advance(60_000);
    await h.tick();
    expect(await abandons(id)).toBe(0);
    expect(h.logs.some((l) => l.includes("not reaping"))).toBe(true);
    h.clock.advance(2000);
    await h.tick();
    expect(await abandons(id)).toBe(1);
  });

  it("reaps a lease claimed before this boot even when its pid is alive again", async () => {
    h.alive.add(4242);
    const id = await orphan("building", 4242);
    await h.tick();
    expect(await abandons(id)).toBe(0);
    h.clock.advance(2000);
    h.bootAt = h.clock.now().getTime() - 1000;
    await h.tick();
    expect(await abandons(id)).toBe(1);
  });

  it("kills its own worker that stalled and treats it as crashed", async () => {
    const id = await h.task("building");
    await h.tick();
    const worker = h.runner.worker(id);
    // The worker's pid is alive but it never heartbeats: dead 10 minutes after expiry.
    for (let i = 0; i < 9; i++) {
      h.clock.advance(40_000);
      await h.tick();
    }
    expect(worker.killed).toBe(false);
    for (let i = 0; i < 9; i++) {
      h.clock.advance(40_000);
      await h.tick();
    }
    expect(worker.killed).toBe(true);
    expect(await abandons(id)).toBe(1);
  });

  it("kills a worker that ignores a kill request past the grace and releases it as stopped", async () => {
    const id = await h.task("building");
    await h.tick();
    await h.store.request("local", id, "kill");
    h.clock.advance(5000);
    await h.tick();
    expect(h.runner.worker(id).killed).toBe(false);
    h.clock.advance(6000);
    await h.tick();
    expect(h.runner.worker(id).killed).toBe(true);
    expect(await active()).toBe(0);
    expect(await abandons(id)).toBe(0);
    expect((await record(id)).waitReason).toBe("stopped on request");
    expect(h.runner.started).toHaveLength(1);
  });
});

describe("runner loop: a worker that honors a kill request", () => {
  it("is not an abandon and is kept out of the queue for the cancel", async () => {
    const id = await h.task("building");
    await h.tick();
    const lease = (await h.store.liveLeases("local"))[0];
    if (!lease) throw new Error("no lease");
    await h.store.release(lease.leaseId, "stopped");
    h.runner.worker(id).finish({ kind: "crashed", detail: "signal SIGKILL" });
    await h.tick();
    expect(await abandons(id)).toBe(0);
    expect((await record(id)).waitReason).toBe("stopped on request");
    expect(h.runner.started).toHaveLength(1);
  });
});

describe("runner loop: stop (R6)", () => {
  it("drain asks every worker to yield, claims nothing, and exits when empty", async () => {
    const a = await h.task();
    await h.tick();
    await h.task();
    await h.registry.requestStop("local", "drain");
    expect(await h.tick()).toEqual({ exit: false });
    expect((await h.store.liveLeases("local")).map((l) => l.request)).toEqual(["yield"]);
    expect(h.runner.started).toHaveLength(1);
    h.runner.worker(a).finish({ kind: "yielded" });
    expect(await h.tick()).toEqual({ exit: true, reason: "stopped after draining" });
    expect(await active()).toBe(0);
  });

  it("now kills every worker and releases stopped with no abandon; the runner is marked stopped", async () => {
    const ids = [await h.task(), await h.task("building")];
    await ticks(2);
    await h.registry.requestStop("local", "now");
    expect(await runLoop(h.deps, { state: h.state })).toBe("stopped now");
    expect(h.runner.started.every((w) => w.killed)).toBe(true);
    expect(await active()).toBe(0);
    for (const id of ids) expect(await abandons(id)).toBe(0);
    expect(await h.registry.live("local", () => false)).toBeUndefined();
  });

  it("--once exits when nothing runs and nothing can be claimed", async () => {
    const id = await h.task();
    expect(await h.tick({ once: true })).toEqual({ exit: false });
    await h.store.transition("local", id, "queued", "human_review");
    h.runner.worker(id).finish({ kind: "settled" });
    expect(await h.tick({ once: true })).toEqual({ exit: true, reason: "idle" });
  });

  it("a stop asked for in this process works like the registry's", async () => {
    await h.task();
    await h.tick();
    expect(await h.tick({ localStop: () => "now" })).toEqual({ exit: true, reason: "stopped now" });
  });

  it("stops at once when its registry row was marked stopped by someone else", async () => {
    await h.registry.markStopped("r1", "replaced");
    expect(await h.tick()).toEqual({ exit: true, reason: "stopped now" });
  });

  it("a failing tick does not end the loop", async () => {
    let calls = 0;
    const queue = new Proxy(h.store, {
      get(target, prop) {
        if (prop === "liveLeases" && calls++ === 0) {
          return async () => {
            throw new Error("SQLITE_BUSY");
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const done = runLoop({ ...h.deps, queue }, { state: h.state, once: true });
    let settled = false;
    void done.then(() => {
      settled = true;
    });
    for (let i = 0; i < 50 && !settled; i++) {
      await new Promise((r) => setImmediate(r));
      h.clock.advance(2000);
    }
    expect(await done).toBe("idle");
    expect(h.logs.some((l) => l.includes("Tick failed: SQLITE_BUSY"))).toBe(true);
  });
});

async function reopen(settings: Partial<RunnerHarness["deps"]["settings"]>) {
  await h.close();
  return makeRunnerHarness({ settings });
}
