import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteRunnerRegistry, SqliteTaskStore } from "@apptoria/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";
import { cancelCommand } from "../src/task-command.js";

/**
 * Hand-off and status in process (milestone 3 design 6.2, 6.3, 13): a live runner is a fresh
 * row in the runner registry, so nothing here starts a process.
 */

const EXAMPLE_SCRIPT = fileURLToPath(
  new URL("../../../examples/fake-run/script.json", import.meta.url),
);

const MACHINES = [
  "normalizer",
  "supervisor",
  "builder",
  "previewNote",
  "securityReviewer",
  "uxReviewer",
  "uiReviewer",
  "codeReviewer",
  "approver",
  "riskClassifier",
  "brainWriter",
];

const CONFIG = {
  machines: Object.fromEntries(
    MACHINES.map((m) => [m, { provider: "anthropic", model: "claude-opus-5-5", maxBudgetUsd: 1 }]),
  ),
  limits: {
    taskBudgetUsd: 10,
    maxConcurrentTasks: 3,
    maxCiAttempts: 3,
    maxApprovalRounds: 3,
    maxTaskDurationMinutes: 300,
    answerReminderDays: 7,
    answerBlockDays: 14,
  },
};

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

describe("hand-off to the runner, cancel, and status (in process)", { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;
  let dbPath: string;
  let planScript: string;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-handoff-"));
    repo = join(base, "demo-app");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ name: "demo-app", private: true, scripts: { test: "node --test" } }),
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "chore: init");
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(CONFIG)};\n`);
    // A plan that touches auth parks at plan_review after the answers.
    const full = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8"));
    // Milestone 8 item 8: the area holds only when an affected file or a touching point backs it.
    const first = full["supervisor:plan"][0];
    const plan = {
      ...first,
      sensitiveAreas: ["auth"],
      affectedFiles: [...first.affectedFiles, "src/auth/session.mjs"],
    };
    planScript = join(base, "plan-script.json");
    writeFileSync(planScript, JSON.stringify({ ...full, "supervisor:plan": [plan] }));
    dbPath = join(base, "home", "factory.db");
    env = {
      APPTORIA_HOME: join(base, "home"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      // Several tasks of one product with the same script: the milestone 1 to 6 scenarios, no turns.
      APPTORIA_TURNS: "off",
      APPTORIA_FAKE_SCRIPT: EXAMPLE_SCRIPT,
      npm_lifecycle_event: "apptoria",
      COREPACK_ROOT: "/corepack",
    };
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  function io(extraEnv: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ...env, ...extraEnv },
      homeDir: base,
      factoryRoot: base,
      isTTY: false,
    };
    return { out, err, io: value, text: () => [...out, ...err].join("\n") };
  }

  let runnerSeq = 0;

  /** Registers a runner on another host with a fresh heartbeat: live for 20 seconds. */
  async function liveRunner(): Promise<void> {
    const registry = new SqliteRunnerRegistry({ path: dbPath });
    try {
      runnerSeq += 1;
      await registry.register(
        {
          runnerId: `r${runnerSeq}`,
          tenantId: "local",
          host: "elsewhere",
          pid: 1,
          build: "b",
          slots: 3,
        },
        () => true,
      );
    } finally {
      await registry.close();
    }
  }

  async function stopRunner(): Promise<void> {
    const registry = new SqliteRunnerRegistry({ path: dbPath });
    try {
      await registry.markStopped(`r${runnerSeq}`, "test");
    } finally {
      await registry.close();
    }
  }

  async function withStore<T>(fn: (store: SqliteTaskStore) => Promise<T>): Promise<T> {
    const store = new SqliteTaskStore({ path: dbPath });
    try {
      return await fn(store);
    } finally {
      await store.close();
    }
  }

  const recordOf = (id: string) => withStore((s) => s.get("local", id));
  const createdId = (text: string) => /Created (T-\d{4})/.exec(text)?.[1] as string;

  it("task --queue with no runner queues the task and says how to start the runner", async () => {
    const bad = io();
    expect(await run(["task", "x", "--repo", repo, "--queue", "--foreground"], bad.io)).toBe(1);
    expect(bad.text()).toContain("Use --queue or --foreground, not both");
    const badPriority = io();
    expect(await run(["task", "x", "--repo", repo, "--priority", "high"], badPriority.io)).toBe(1);
    expect(badPriority.text()).toContain("--priority must be one of low, normal, urgent");

    const c = io();
    expect(
      await run(
        ["task", "add a health endpoint", "--repo", repo, "--queue", "--priority", "urgent"],
        c.io,
      ),
    ).toBe(0);
    const id = createdId(c.text());
    expect(c.text()).toContain("priority urgent, previews: auto)");
    expect(c.out).toContain(`${id} is queued for the runner (0 of 3 slots in use)`);
    expect(c.out).toContain(
      "The runner is not running. Start it with: corepack pnpm apptoria runner start",
    );
    expect(await recordOf(id)).toMatchObject({
      state: "queued",
      dispatch: "runner",
      task: { priority: "urgent" },
    });
  });

  it("task, answer, resume, and plan hand off to a live runner and run here with --foreground", async () => {
    await liveRunner();
    const queued = io();
    expect(await run(["task", "add a health endpoint", "--repo", repo], queued.io)).toBe(0);
    const id = createdId(queued.text());
    expect(queued.out).toContain(`${id} is queued for the runner (0 of 3 slots in use)`);
    expect(queued.out).toContain(
      `Follow it: corepack pnpm apptoria runner logs --task ${id}, or corepack pnpm apptoria status`,
    );
    expect(await recordOf(id)).toMatchObject({ state: "queued", dispatch: "runner" });

    // --foreground runs here even with a live runner, and takes the task back.
    const fg = io();
    expect(await run(["resume", id, "--foreground", "--no-input"], fg.io)).toBe(0);
    expect(fg.text()).toContain(`${id} is awaiting_answers`);
    expect(await recordOf(id)).toMatchObject({ state: "awaiting_answers", dispatch: "manual" });

    // Milestone 8 item 30: with no file, answer shows the questions and the two commands.
    const shown = io();
    expect(await run(["answer", id], shown.io)).toBe(0);
    expect(shown.out).toContain(`${id}, round 1: 1 question(s).`);
    expect(shown.out.some((l) => l.includes("(recommended)"))).toBe(true);
    expect(shown.out).toContain(`  corepack pnpm apptoria answer ${id} --template answers.json`);
    expect(shown.out).toContain(`  corepack pnpm apptoria answer ${id} --answers answers.json`);

    // The answers are recorded here; the rest of the run goes to the runner.
    const template = join(base, "answers.json");
    expect(await run(["answer", id, "--template", template], io().io)).toBe(0);
    await liveRunner();
    const answered = io();
    expect(await run(["answer", id, "--answers", template], answered.io)).toBe(0);
    expect(answered.text()).toContain(`Recorded 1 answer(s) and 0 unanswered for ${id}`);
    expect(answered.out).toContain(`${id} is queued for the runner (0 of 3 slots in use)`);
    expect(await recordOf(id)).toMatchObject({ state: "analyzing", dispatch: "runner" });

    // resume of a runnable task hands it off again; no runner means it runs here.
    await liveRunner();
    const resumed = io();
    expect(await run(["resume", id], resumed.io)).toBe(0);
    expect(resumed.out).toContain(`${id} is queued for the runner (0 of 3 slots in use)`);
    await stopRunner();
    const here = io();
    expect(await run(["resume", id], here.io)).toBe(0);
    expect(here.text()).toMatch(new RegExp(`${id} is human_review: Risk medium: `));
    expect(await recordOf(id)).toMatchObject({ state: "human_review", dispatch: "manual" });

    // plan --approve hands off; plan --approve --foreground would run here.
    const scriptEnv = { APPTORIA_FAKE_SCRIPT: planScript };
    const created = io(scriptEnv);
    expect(
      await run(["task", "add a login check", "--repo", repo, "--foreground"], created.io),
    ).toBe(0);
    const planId = createdId(created.text());
    const planAnswers = join(base, "plan-answers.json");
    expect(await run(["answer", planId, "--template", planAnswers], io(scriptEnv).io)).toBe(0);
    const toReview = io(scriptEnv);
    expect(await run(["answer", planId, "--answers", planAnswers], toReview.io)).toBe(0);
    expect(toReview.text()).toContain(`${planId} is plan_review`);
    await liveRunner();
    const approved = io(scriptEnv);
    expect(await run(["plan", planId, "--approve"], approved.io)).toBe(0);
    expect(approved.out).toContain(`Plan approved for ${planId}.`);
    expect(approved.out).toContain(`${planId} is queued for the runner (0 of 3 slots in use)`);
    expect(await recordOf(planId)).toMatchObject({ state: "building", dispatch: "runner" });
    await stopRunner();
  });

  it("status shows the runner line, the markers, and the waiting block; status T-NNNN the runs", async () => {
    const parked = io();
    expect(
      await run(["task", "add a ping endpoint", "--repo", repo, "--foreground"], parked.io),
    ).toBe(0);
    const parkedId = createdId(parked.text());
    const running = io();
    expect(
      await run(["task", "add a version endpoint", "--repo", repo, "--queue"], running.io),
    ).toBe(0);
    const runningId = createdId(running.text());
    const deferred = io();
    expect(await run(["task", "add a time endpoint", "--repo", repo, "--queue"], deferred.io)).toBe(
      0,
    );
    const deferredId = createdId(deferred.text());
    await withStore(async (store) => {
      await store.defer("local", deferredId, "2999-01-01T00:00:00.000Z", "daily spend cap");
      await store.claimTask({
        tenantId: "local",
        taskId: runningId,
        owner: { kind: "runner", runnerId: "r1", host: "elsewhere", pid: 1 },
        leaseMs: 90_000,
      });
    });

    const off = io();
    expect(await run(["status"], off.io)).toBe(0);
    expect(off.out).toContain(
      "Runner: not running. Start it with: corepack pnpm apptoria runner start",
    );

    await liveRunner();
    const s = io();
    expect(await run(["status"], s.io)).toBe(0);
    const text = s.text();
    expect(text).toMatch(
      /Runner: running \(pid 1, 1 of 3 slots, since \d{4}-\d\d-\d\d \d\d:\d\d, previews: 0 of 3\)/,
    );
    expect(text).toMatch(new RegExp(`${runningId} .*\\[running\\]`));
    expect(text).toMatch(
      new RegExp(`${deferredId} .*\\[waits until 2999-01-01 \\d\\d:\\d\\d: daily spend cap\\]`),
    );
    // The task from the first test is still queued for the runner.
    expect(text).toMatch(/T-0001 .*\[queued for the runner\]/);
    expect(text).toMatch(/Waiting for you \(\d+\)/);
    expect(text).toContain(
      `  ${parkedId}  awaiting_answers  Run: corepack pnpm apptoria resume ${parkedId}  (answer in the terminal)`,
    );
    expect(text).toContain(
      "  T-0002  human_review  [risk medium]  Run: corepack pnpm apptoria review T-0002  (the change, its reviews, and the verdicts)",
    );

    const detail = io();
    expect(await run(["status", parkedId], detail.io)).toBe(0);
    expect(detail.text()).toMatch(
      /Runs \(last 1\):\n {2}\S+( \S+)? {2}terminal pid \d+, from queued: settled at /,
    );
    expect(detail.text()).not.toContain("stopped unexpectedly");
    await withStore(async (store) => {
      const lease = (await store.liveLeases("local")).find((l) => l.taskId === runningId);
      if (lease) await store.release(lease.leaseId, "settled");
    });
    await stopRunner();
  });

  it("cancel on a leased task sends a kill request and waits for the lease to end", async () => {
    const created = io();
    expect(await run(["task", "add a stats endpoint", "--repo", repo, "--queue"], created.io)).toBe(
      0,
    );
    const id = createdId(created.text());
    const claim = await withStore((store) =>
      store.claimTask({
        tenantId: "local",
        taskId: id,
        owner: { kind: "runner", runnerId: "r1", host: hostname(), pid: process.pid },
        leaseMs: 90_000,
      }),
    );
    if ("refused" in claim) throw new Error("not claimed");

    const stuck = io();
    expect(await cancelCommand([id], stuck.io, { waitMs: 300 })).toBe(1);
    expect(stuck.out).toContain(`${id} is running in the runner; asked it to stop.`);
    expect(stuck.text()).toMatch(
      new RegExp(`${id} did not stop within \\d+ seconds?; nothing was cancelled\\.`),
    );
    const live = await withStore((store) => store.liveLeases("local"));
    expect(live.find((l) => l.taskId === id)?.request).toBe("kill");
    expect((await recordOf(id))?.state).toBe("queued");

    // The holder releases its lease, as a worker does on a kill request.
    const releaser = new SqliteTaskStore({ path: dbPath });
    const timer = setTimeout(() => void releaser.release(claim.lease.leaseId, "stopped"), 300);
    try {
      const c = io();
      expect(await cancelCommand([id], c.io, { waitMs: 10_000 })).toBe(0);
      expect(c.out).toContain(`${id} is cancelled: Cancelled by operator`);
    } finally {
      clearTimeout(timer);
      await releaser.close();
    }
    expect((await recordOf(id))?.state).toBe("cancelled");
  });
});
