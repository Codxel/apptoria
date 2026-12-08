import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteRunnerRegistry, SqliteTaskStore } from "@apptoria/adapters";
import { describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";
import { daemonEnv, realEnv } from "../src/runner-process.js";

function io(env: Record<string, string | undefined>, factoryRoot: string) {
  const out: string[] = [];
  const err: string[] = [];
  const value: Io = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env,
    homeDir: factoryRoot,
    factoryRoot,
    isTTY: false,
  };
  return { io: value, out, err };
}

function home() {
  const base = mkdtempSync(join(tmpdir(), "apptoria-runner-cli-"));
  return { base, env: { APPTORIA_HOME: join(base, "home") } };
}

describe("apptoria runner (in process)", () => {
  it("runner status exits 4 when no runner is running", async () => {
    const { base, env } = home();
    const t = io(env, base);
    expect(await run(["runner", "status"], t.io)).toBe(4);
    expect(t.out[0]).toBe("Runner: not running. Start it with: apptoria runner start");
    const json = io(env, base);
    expect(await run(["runner", "status", "--json"], json.io)).toBe(4);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({ running: false, slotsInUse: 0 });
  });

  it("runner status shows a live runner, its tasks, the queue, deferred tasks, and an old build", async () => {
    const { base, env } = home();
    const dbPath = join(base, "home", "factory.db");
    const store = new SqliteTaskStore({ path: dbPath });
    const registry = new SqliteRunnerRegistry({ path: dbPath });
    try {
      const newTask = () =>
        store.create({
          tenantId: "local",
          projectId: "demo",
          source: "manual",
          kind: "feature",
          title: "A task",
          description: "",
          attachments: [],
          priority: "normal",
          requestedBy: "operator",
          budgetUsd: 10,
          previews: { mode: "off" },
          language: "en",
        });
      const running = (await newTask()).task.id;
      const queued = (await newTask()).task.id;
      const deferred = (await newTask()).task.id;
      for (const id of [running, queued, deferred]) await store.enqueue("local", id);
      await store.defer(
        "local",
        deferred,
        "2999-01-01T00:00:00.000Z",
        "the last run stopped unexpectedly",
      );
      await store.claimTask({
        tenantId: "local",
        taskId: running,
        owner: { kind: "runner", runnerId: "r1", host: "pc", pid: process.pid },
        leaseMs: 90_000,
      });
      await registry.register(
        {
          runnerId: "r1",
          tenantId: "local",
          host: "elsewhere",
          pid: 1,
          build: "0.0.1+old",
          slots: 3,
        },
        () => true,
      );
      const t = io(env, base);
      expect(await run(["runner", "status"], t.io)).toBe(0);
      const text = t.out.join("\n");
      expect(text).toContain("Runner: running (pid 1, 1 of 3 slots");
      expect(text).toMatch(new RegExp(`${running}\\s+queued`));
      expect(text).toContain(`Queued for the runner: 1 (${queued})`);
      expect(text).toContain(`${deferred}  waits until`);
      expect(text).toContain("the last run stopped unexpectedly");
      expect(text).toContain(
        "The runner is running an older build. Restart it: apptoria runner restart",
      );
    } finally {
      await store.close();
      await registry.close();
    }
  });

  it("runner stop when nothing runs says so and exits 0", async () => {
    const { base, env } = home();
    const t = io(env, base);
    expect(await run(["runner", "stop"], t.io)).toBe(0);
    expect(t.out).toEqual(["The runner is not running."]);
  });

  it("runner logs prints the tail of the right file", async () => {
    const { base, env } = home();
    const runnerDir = join(base, "home", "runner");
    const empty = io(env, base);
    expect(await run(["runner", "logs"], empty.io)).toBe(0);
    expect(empty.out[0]).toContain("No log yet");
    mkdirSync(join(runnerDir, "tasks"), { recursive: true });
    writeFileSync(join(runnerDir, "runner.log"), "a\nb\nc\n");
    writeFileSync(join(runnerDir, "tasks", "T-0001.log"), "task line\n");
    writeFileSync(join(runnerDir, "notices.jsonl"), '{"message":"n"}\n');
    const tail = io(env, base);
    expect(await run(["runner", "logs", "--lines", "2"], tail.io)).toBe(0);
    expect(tail.out).toEqual(["b", "c"]);
    const task = io(env, base);
    await run(["runner", "logs", "--task", "T-0001"], task.io);
    expect(task.out).toEqual(["task line"]);
    const notices = io(env, base);
    await run(["runner", "logs", "--notices"], notices.io);
    expect(notices.out).toEqual(['{"message":"n"}']);
    const bad = io(env, base);
    expect(await run(["runner", "logs", "--task", "nope"], bad.io)).toBe(1);
  });

  it("runner autostart --print prints a .cmd and a user unit and writes nothing", async () => {
    const { base, env } = home();
    const before = readdirSync(base);
    const t = io(env, base);
    expect(await run(["runner", "autostart", "--print"], t.io)).toBe(0);
    const text = t.out.join("\n");
    expect(text).toContain(`cd /d "${base}"`);
    expect(text).toContain("corepack pnpm apptoria runner start");
    expect(text).toContain("[Service]");
    expect(text).toContain("Nothing was written.");
    expect(readdirSync(base)).toEqual(before);
    const refused = io(env, base);
    expect(await run(["runner", "autostart"], refused.io)).toBe(1);
    expect(refused.err[0]).toContain("never installs an autostart");
  });

  it("rejects an unknown subcommand and a bad --slots", async () => {
    const { base, env } = home();
    expect(await run(["runner", "fly"], io(env, base).io)).toBe(1);
    expect(await run(["runner", "start", "--slots", "0"], io(env, base).io)).toBe(1);
  });

  it("apptoria worker needs a task id and a lease", async () => {
    const { base, env } = home();
    const t = io(env, base);
    expect(await run(["worker", "T-0001"], t.io)).toBe(1);
    expect(t.err[0]).toContain("Missing --lease");
  });
});

describe("the daemon's environment", () => {
  it("drops values that came from .env and makes path settings absolute", () => {
    const { base } = home();
    const t = io(
      {
        ANTHROPIC_API_KEY: "from-file",
        PATH: "/bin",
        APPTORIA_HOME: "relative/home",
        APPTORIA_FAKE_SCRIPT: "script.json",
      },
      base,
    );
    t.io.envFromFile = new Set(["ANTHROPIC_API_KEY"]);
    expect(realEnv(t.io)).toEqual({
      PATH: "/bin",
      APPTORIA_HOME: "relative/home",
      APPTORIA_FAKE_SCRIPT: "script.json",
    });
    const env = daemonEnv(t.io, {
      home: "/abs/home",
      dbPath: "/abs/home/factory.db",
      runsDir: "/abs/home/runs",
      projectsDir: "/abs/home/projects",
      tenantId: "local",
      operator: "operator",
      worktreesDir: "/abs/home/worktrees",
      fakeFallthrough: false,
      autoMergeOff: false,
      learningOff: false,
      previewsOff: false,
      turnsOff: false,
      syncOff: false,
      fakeScriptPath: "/abs/script.json",
      agentConfigDir: "/abs/home/claude",
      tempDir: "/abs/home/tmp",
      browsersDir: "/abs/home/browsers",
      runnerDir: "/abs/home/runner",
      backupsDir: "/abs/home/backups",
    });
    expect(env).toEqual({
      PATH: "/bin",
      APPTORIA_HOME: "/abs/home",
      APPTORIA_FAKE_SCRIPT: "/abs/script.json",
    });
  });
});
