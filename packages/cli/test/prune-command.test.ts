import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { SqliteRunnerRegistry } from "@apptoria/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("apptoria prune", { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let home: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-cli-prune-"));
    repo = join(base, "demo-app");
    home = join(base, "home");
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
    env = {
      APPTORIA_HOME: home,
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      APPTORIA_FAKE_SCRIPT: EXAMPLE_SCRIPT,
    };
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  function io() {
    const out: string[] = [];
    const err: string[] = [];
    const stdin = new PassThrough();
    stdin.end("");
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env,
      homeDir: base,
      factoryRoot: base,
      stdin,
      isTTY: false,
    };
    return { io: value, text: () => [...out, ...err].join("\n") };
  }

  async function cmd(...argv: string[]): Promise<{ code: number; text: string }> {
    const c = io();
    const code = await run(argv, c.io);
    return { code, text: c.text() };
  }

  /** The `All time` line of `apptoria cost`, in USD. */
  async function allTime(): Promise<number> {
    const { text } = await cmd("cost");
    const match = /All time\s+\$(\d+\.\d\d)/.exec(text);
    return Number(match?.[1]);
  }

  it("lists only, refuses an unfinished task, and names the cancel command", async () => {
    for (let i = 0; i < 2; i++) {
      const created = await cmd("task", "add a health endpoint", "--repo", repo, "--no-input");
      expect(created.code).toBe(0);
    }
    expect((await cmd("cancel", "T-0001")).code).toBe(0);

    const refused = await cmd("prune", "T-0001", "T-0002", "--yes");
    expect(refused.code).toBe(2);
    expect(refused.text).toContain("Tasks from T-0001 to T-0002 (2)");
    expect(refused.text).toContain("Refused: nothing was removed.");
    expect(refused.text).toContain(
      "T-0002 is awaiting_answers, not done or cancelled. Cancel it first: apptoria cancel T-0002",
    );
    expect(existsSync(join(home, "runs", "T-0001"))).toBe(true);

    const listed = await cmd("prune", "T-0001", "T-0001");
    expect(listed.code).toBe(0);
    expect(listed.text).toMatch(/T-0001 {2}cancelled\s+\$\d+\.\d\d {2}Add a health endpoint/);
    expect(listed.text).toContain(
      "Nothing was removed. To remove these records, after a backup: apptoria prune T-0001 T-0001 --yes",
    );
    expect((await cmd("status", "T-0001")).code).toBe(0);

    const empty = await cmd("prune", "T-0040", "T-0050");
    expect(empty.code).toBe(0);
    expect(empty.text).toContain("No tasks from T-0040 to T-0050. Nothing to remove.");
    expect((await cmd("prune", "T-0002", "T-0001")).code).toBe(1);
    expect((await cmd("prune", "T-0001")).code).toBe(1);
  });

  it("refuses while the runner runs", async () => {
    const registry = new SqliteRunnerRegistry({ path: join(home, "factory.db") });
    try {
      await registry.register(
        { runnerId: "r1", tenantId: "local", host: "elsewhere", pid: 1, build: "b", slots: 3 },
        () => true,
      );
      const refused = await cmd("prune", "T-0001", "T-0001", "--yes");
      expect(refused.code).toBe(2);
      expect(refused.text).toContain("The runner is running. Stop it first: apptoria runner stop");
      await registry.markStopped("r1", "test");
    } finally {
      await registry.close();
    }
  });

  it("removes nothing when the backup fails", async () => {
    // A file where the backups folder goes makes the backup fail.
    writeFileSync(join(home, "backups"), "not a folder");
    try {
      const failed = await cmd("prune", "T-0001", "T-0001", "--yes");
      expect(failed.code).toBe(1);
      expect(failed.text).toContain("The backup failed, so nothing was removed.");
      expect(existsSync(join(home, "runs", "T-0001"))).toBe(true);
      expect((await cmd("status", "T-0001")).code).toBe(0);
    } finally {
      rmSync(join(home, "backups"), { force: true });
    }
  });

  it("backs up, removes the rows and the files, keeps the product, and never reuses the id", async () => {
    const branchesBefore = git(repo, "branch", "--list", "factory/*");
    const totalBefore = await allTime();
    const ownCost = Number(/spent \$(\d+\.\d\d)/.exec((await cmd("cost", "T-0001")).text)?.[1]);
    expect(ownCost).toBeGreaterThan(0);
    // Leftovers a crash could leave: a preview snapshot folder and a runner task log.
    const snapshot = join(home, "worktrees", "local", "demo-app", "T-0001-P1");
    mkdirSync(snapshot, { recursive: true });
    writeFileSync(join(snapshot, "index.html"), "x");
    const otherSnapshot = join(home, "worktrees", "local", "demo-app", "T-0002-P1");
    mkdirSync(otherSnapshot, { recursive: true });
    mkdirSync(join(home, "runner", "tasks"), { recursive: true });
    writeFileSync(join(home, "runner", "tasks", "T-0001.log"), "log");
    writeFileSync(join(home, "runner", "tasks", "T-0001.log.1"), "log");
    writeFileSync(join(home, "runner", "tasks", "T-0002.log"), "log");

    const pruned = await cmd("prune", "T-0001", "T-0001", "--yes");
    expect(pruned.code).toBe(0);
    const backupLine = /Backup verified: (.+)$/m.exec(pruned.text);
    expect(backupLine?.[1] && existsSync(join(backupLine[1], "factory.db"))).toBe(true);
    expect(pruned.text).toMatch(/Removed 1 task\(s\) from the database: tasks 1, task_events \d+/);
    expect(pruned.text).toContain(`Spend history removed: $${ownCost.toFixed(2)}.`);
    expect(pruned.text).toContain("Product repositories and their branches were not touched.");
    expect(pruned.text).toContain("Task ids are not reused: the next task is T-0003.");

    expect(existsSync(join(home, "runs", "T-0001"))).toBe(false);
    expect(existsSync(snapshot)).toBe(false);
    expect(existsSync(join(home, "runner", "tasks", "T-0001.log"))).toBe(false);
    expect(existsSync(join(home, "runner", "tasks", "T-0001.log.1"))).toBe(false);
    expect(existsSync(join(home, "runs", "T-0002"))).toBe(true);
    expect(existsSync(otherSnapshot)).toBe(true);
    expect(existsSync(join(home, "runner", "tasks", "T-0002.log"))).toBe(true);
    expect(git(repo, "branch", "--list", "factory/*")).toBe(branchesBefore);

    const gone = await cmd("status", "T-0001");
    expect(gone.code).toBe(1);
    expect((await cmd("status", "T-0002")).code).toBe(0);
    expect(await allTime()).toBeCloseTo(totalBefore - ownCost, 2);

    const next = await cmd("task", "add a health endpoint", "--repo", repo, "--no-input");
    expect(next.text).toContain("T-0003 is awaiting_answers");
  });
});
