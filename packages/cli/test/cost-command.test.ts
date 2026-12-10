import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteCostLedger } from "@apptoria/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDateFlag, periodStart, todayLine } from "../src/cost-command.js";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

/** `apptoria cost`, `resume --add-budget`, and the daily cap in the CLI (design section 8). */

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
    dailyBudgetUsd: 30,
  },
};

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

describe("cost helpers", () => {
  it("parses dates and periods in local time", () => {
    expect(parseDateFlag("2026-12-07", "--since")).toEqual(new Date(2026, 11, 7));
    expect(parseDateFlag("2026-12-07", "--until", true)).toEqual(new Date(2026, 11, 8));
    expect(parseDateFlag("2026-12-07T10:00:00Z", "--since").toISOString()).toBe(
      "2026-12-07T10:00:00.000Z",
    );
    expect(() => parseDateFlag("yesterday", "--since")).toThrow("--since must be a date");
    const now = new Date(2026, 11, 7, 15, 0);
    expect(periodStart("today", now)).toEqual(new Date(2026, 11, 7));
    expect(periodStart("week", now)).toEqual(new Date(2026, 11, 1));
    expect(periodStart("month", now)).toEqual(new Date(2026, 11, 1));
    expect(periodStart("all", now)).toBeUndefined();
    expect(todayLine(3.2, 30)).toBe("Today: $3.20 of $30.00");
    expect(todayLine(3.2, undefined)).toBe("Today: $3.20 (no daily cap)");
  });
});

describe("apptoria cost, resume --add-budget, and the daily cap (in process)", {
  timeout: 120_000,
}, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-cost-"));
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
    env = {
      APPTORIA_HOME: join(base, "home"),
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

  const createdId = (text: string) => /Created (T-\d{4})/.exec(text)?.[1] as string;

  it("shows the default view, --by groups, one task, --json, and --rebuild", async () => {
    const empty = io();
    expect(await run(["cost"], empty.io)).toBe(0);
    expect(empty.text()).toContain("Today        $0.00 of $30.00 daily cap");
    expect(empty.text()).toContain("No spend recorded yet.");

    const c = io();
    expect(await run(["task", "add a health endpoint", "--repo", repo], c.io)).toBe(0);
    const id = createdId(c.text());
    // Normalizer and one analysis at $0.01 each (the fake default).
    const view = io();
    expect(await run(["cost"], view.io)).toBe(0);
    const text = view.text();
    expect(text).toContain("Spend (tenant local)");
    expect(text).toContain("Today        $0.02 of $30.00 daily cap");
    expect(text).toContain("All time     $0.02");
    expect(text).toContain(
      `Top tasks (1, all time):\n  ${id}  demo-app  Add a health endpoint  $0.02`,
    );

    const json = io();
    expect(await run(["cost", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.out.join("\n"))).toMatchObject({
      today: 0.02,
      all: 0.02,
      dailyCapUsd: 30,
      topTasks: [{ taskId: id, costUsd: 0.02, steps: 2 }],
    });

    const byMachine = io();
    expect(await run(["cost", "--by", "machine", "--period", "today"], byMachine.io)).toBe(0);
    expect(byMachine.text()).toContain("Spend by machine (today)");
    expect(byMachine.text()).toMatch(
      / {2}supervisor {2}\$0\.01 {2}1 step, \d+ in \/ \d+ out tokens/,
    );
    expect(byMachine.text()).toContain("  Total  $0.02");

    const byProject = io();
    expect(
      await run(["cost", "--by", "project", "--since", "2000-01-01", "--json"], byProject.io),
    ).toBe(0);
    expect(JSON.parse(byProject.out.join("\n"))).toEqual([
      expect.objectContaining({ key: "demo-app", steps: 2 }),
    ]);
    const none = io();
    expect(await run(["cost", "--by", "task", "--until", "2000-01-01"], none.io)).toBe(0);
    expect(none.text()).toContain("No spend recorded for this selection.");

    // A milestone 1 row has no provider.
    const ledger = new SqliteCostLedger({ path: join(base, "home", "factory.db") });
    await ledger.record([
      {
        tenantId: "local",
        taskId: id,
        projectId: "demo-app",
        machine: "builder",
        step: "build",
        model: "old-model",
        startedAt: "2026-01-01T00:00:00.000Z",
        finishedAt: "2026-01-01T00:01:00.000Z",
        costUsd: 1,
        inputTokens: 10,
        outputTokens: 2,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
        result: "success",
      },
    ]);
    await ledger.close();
    const task = io();
    expect(await run(["cost", id], task.io)).toBe(0);
    expect(task.out[0]).toBe(`${id}  demo-app  Add a health endpoint`);
    expect(task.text()).toContain("Budget: $8.00, spent $1.02 ($6.98 left)");
    expect(task.text()).toMatch(/By machine: builder \$1\.00, (normalizer|supervisor) \$0\.01/);
    expect(task.text()).toContain("build (builder)  (not recorded) old-model  10 in, 2 out");
    expect(task.text()).toMatch(
      /analyze \(supervisor\) {2}\S+ claude-opus-5-5 .* \$0\.01 {2}success/,
    );
    const byProvider = io();
    expect(await run(["cost", "--by", "provider"], byProvider.io)).toBe(0);
    expect(byProvider.text()).toContain("(not recorded)  $1.00");

    const rebuild = io();
    expect(await run(["cost", "--rebuild"], rebuild.io)).toBe(0);
    expect(rebuild.text()).toBe(
      "Rescanned 2 step record(s) from the run folders. The ledger holds $1.02 in all.",
    );

    const bad = io();
    expect(await run(["cost", "--by", "week"], bad.io)).toBe(1);
    expect(bad.text()).toContain("--by must be one of task, project, machine");
    const badPeriod = io();
    expect(await run(["cost", "--period", "year"], badPeriod.io)).toBe(1);
    const missing = io();
    expect(await run(["cost", "T-0999"], missing.io)).toBe(1);
  });

  it("resume --add-budget raises the budget of a task blocked on it, then retries", async () => {
    const c = io();
    expect(
      await run(["task", "add a ping endpoint", "--repo", repo, "--budget", "0.01"], c.io),
    ).toBe(2);
    const id = createdId(c.text());
    expect(c.text()).toContain(`${id} is blocked: Budget exhausted: spent $0.01 of $0.01`);
    const bad = io();
    expect(await run(["resume", id, "--add-budget", "0"], bad.io)).toBe(1);
    expect(bad.text()).toContain("--add-budget must be a positive number of USD");
    const r = io();
    expect(await run(["resume", id, "--add-budget", "2", "--no-input"], r.io)).toBe(0);
    expect(r.out).toContain(`Raised the budget of ${id} by $2.00: $0.01 to $2.01.`);
    expect(r.text()).toContain(`${id} is awaiting_answers`);
    const s = io();
    expect(await run(["status", id], s.io)).toBe(0);
    expect(s.text()).toMatch(/Spent: \$0\.02 of \$2\.01/);
  });

  it("resume --reduce-scope refuses a task without an approved plan and leaves it blocked", async () => {
    const c = io();
    expect(
      await run(["task", "add a version endpoint", "--repo", repo, "--budget", "0.01"], c.io),
    ).toBe(2);
    const id = createdId(c.text());
    const empty = io();
    expect(await run(["resume", id, "--reduce-scope", "  "], empty.io)).toBe(1);
    expect(empty.text()).toContain("--reduce-scope needs the text of what to leave out");
    const r = io();
    expect(
      await run(["resume", id, "--reduce-scope", "Leave the docs out", "--no-input"], r.io),
    ).toBe(1);
    expect(r.text()).toContain(`${id} has no approved plan to reduce`);
    expect(r.text()).toContain(
      `${id} is still blocked. Resume it as planned: apptoria resume ${id}`,
    );
    const s = io();
    expect(await run(["status", id], s.io)).toBe(0);
    expect(s.text()).toContain("State: blocked");
  });

  it("a foreground task at the daily cap waits for midnight instead of blocking", async () => {
    const capEnv = { APPTORIA_DAILY_BUDGET_USD: "0.01" };
    const c = io(capEnv);
    expect(await run(["task", "add a time endpoint", "--repo", repo], c.io)).toBe(0);
    const id = createdId(c.text());
    expect(c.text()).toContain(`${id} is analyzing`);
    expect(c.text()).toMatch(
      /It waits until \d{4}-\d\d-\d\d 00:00: Daily spend cap reached: \$\d+\.\d\d of \$0\.01\./,
    );
    expect(c.text()).toContain(
      `Run: apptoria resume ${id} after that, or raise limits.dailyBudgetUsd (or APPTORIA_DAILY_BUDGET_USD) and resume now.`,
    );
    const s = io(capEnv);
    expect(await run(["status"], s.io)).toBe(0);
    expect(s.text()).toMatch(/Today: \$\d+\.\d\d of \$0\.01/);
    const off = io({ APPTORIA_DAILY_BUDGET_USD: "off" });
    expect(await run(["runner", "status"], off.io)).toBe(4);
    expect(off.text()).toMatch(/Today: \$\d+\.\d\d \(no daily cap\)/);
    const wrong = io({ APPTORIA_DAILY_BUDGET_USD: "lots" });
    expect(await run(["status"], wrong.io)).toBe(1);
    expect(wrong.text()).toContain("APPTORIA_DAILY_BUDGET_USD must be a number of USD");
  });
});
