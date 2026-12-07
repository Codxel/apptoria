import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Liveness, type RunnerInfo, runnerIsDead } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteRunnerRegistry } from "../src/sqlite/sqlite-runner-registry.js";

const START = Date.UTC(2026, 11, 7, 9, 0, 0);

function input(runnerId: string, pid = 100) {
  return { runnerId, tenantId: "local", host: "pc", pid, build: "0.1.0+1", slots: 3 };
}

describe("SqliteRunnerRegistry (Q6)", () => {
  let clock = START;
  const now = () => new Date(clock);
  let registry: SqliteRunnerRegistry | undefined;
  const open = (path = ":memory:") => {
    registry = new SqliteRunnerRegistry({ path, now });
    return registry;
  };
  const never = () => false;
  const always = () => true;

  afterEach(async () => {
    await registry?.close();
    registry = undefined;
    clock = START;
  });

  it("registers a runner and returns the live one to a second register", async () => {
    const r = open();
    const first = await r.register(input("r1"), never);
    expect(first.registered).toBe(true);
    if (!first.registered) throw new Error("unreachable");
    expect(first.runner).toMatchObject({ runnerId: "r1", pid: 100, slots: 3, build: "0.1.0+1" });
    expect(first.runner.startedAt).toBe(new Date(START).toISOString());
    const second = await r.register(input("r2", 200), never);
    expect(second).toMatchObject({ registered: false, live: { runnerId: "r1" } });
    expect(await r.live("local", never)).toMatchObject({ runnerId: "r1" });
    expect(await r.live("other", never)).toBeUndefined();
  });

  it("replaces a dead runner and marks it stopped", async () => {
    const r = open();
    await r.register(input("r1"), never);
    clock += 60_000;
    const second = await r.register(input("r2", 200), (runner) => runner.runnerId === "r1");
    expect(second).toMatchObject({ registered: true, runner: { runnerId: "r2" } });
    expect(await r.live("local", never)).toMatchObject({ runnerId: "r2" });
    // r1 is marked stopped: its heartbeat now tells it to stop at once.
    expect(await r.heartbeat("r1")).toEqual({ stopRequest: "now" });
  });

  it("round-trips a stop request; now is never weakened to drain", async () => {
    const r = open();
    await r.register(input("r1"), never);
    expect(await r.heartbeat("r1", "busy")).toEqual({});
    expect(await r.requestStop("local", "drain")).toMatchObject({
      runnerId: "r1",
      stopRequest: "drain",
      statusNote: "busy",
    });
    expect(await r.heartbeat("r1")).toEqual({ stopRequest: "drain" });
    await r.requestStop("local", "now");
    await r.requestStop("local", "drain");
    expect(await r.heartbeat("r1")).toEqual({ stopRequest: "now" });
    await r.markStopped("r1", "stopped now");
    expect(await r.live("local", never)).toBeUndefined();
    expect(await r.requestStop("local", "drain")).toBeUndefined();
  });

  it("heartbeat moves the heartbeat time and the status note; an unknown runner must stop", async () => {
    const r = open();
    await r.register(input("r1"), never);
    clock += 5000;
    await r.heartbeat("r1", "paused: daily cap");
    const live = (await r.live("local", never)) as RunnerInfo;
    expect(live.heartbeatAt).toBe(new Date(START + 5000).toISOString());
    expect(live.statusNote).toBe("paused: daily cap");
    expect(await r.heartbeat("nope")).toEqual({ stopRequest: "now" });
    expect(await r.live("local", always)).toBeUndefined();
  });

  it("two connections on one file see one live runner", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "apptoria-runners-")), "factory.db");
    const a = open(path);
    const b = new SqliteRunnerRegistry({ path, now });
    try {
      expect((await a.register(input("r1"), never)).registered).toBe(true);
      expect(await b.register(input("r2", 200), never)).toMatchObject({ registered: false });
    } finally {
      await b.close();
    }
  });
});

describe("runnerIsDead (design 4.3)", () => {
  const runner: RunnerInfo = {
    ...input("r1"),
    startedAt: new Date(START).toISOString(),
    heartbeatAt: new Date(START + 10_000).toISOString(),
  };
  const live = (overrides: Partial<Liveness> = {}): Liveness => ({
    host: "pc",
    now: new Date(START + 15_000),
    isAlive: () => true,
    beforeBoot: () => false,
    ...overrides,
  });

  it("is alive with a fresh heartbeat and a live pid", () => {
    expect(runnerIsDead(runner, live())).toBe(false);
  });

  it("is dead when stopped, silent too long, its pid is gone, or it started before boot", () => {
    expect(runnerIsDead({ ...runner, stoppedAt: runner.heartbeatAt }, live())).toBe(true);
    expect(runnerIsDead(runner, live({ now: new Date(START + 31_000) }))).toBe(true);
    expect(runnerIsDead(runner, live({ isAlive: () => false }))).toBe(true);
    expect(runnerIsDead(runner, live({ beforeBoot: () => true }))).toBe(true);
  });

  it("does not check pids of another host", () => {
    expect(runnerIsDead({ ...runner, host: "container" }, live({ isAlive: () => false }))).toBe(
      false,
    );
  });
});
