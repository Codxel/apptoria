import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

/** `apptoria review`, `approve`, and `reject` in process with the fake engine (design 7, 13). */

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

const BRANCH = "factory/T-0001-add-a-health-endpoint";
const PREFIX = "corepack pnpm apptoria";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("apptoria review, approve, reject (fake engine)", { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-decision-"));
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
    // The example script plus a second builder step (the fix after `reject`) and a second
    // review of each kind (review round 3).
    const full = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8"));
    const fix = {
      files: {
        "src/health.mjs":
          '/** Reports the service status and uptime. */\nexport function health() {\n  return { status: "ok", uptimeSeconds: Math.round(process.uptime()) };\n}\n',
        "test/health.test.mjs":
          'import assert from "node:assert/strict";\nimport test from "node:test";\nimport { health } from "../src/health.mjs";\n\ntest("health returns status ok", () => {\n  assert.equal(health().status, "ok");\n});\n\ntest("health returns the uptime", () => {\n  assert.equal(typeof health().uptimeSeconds, "number");\n});\n',
      },
      commit: "fix(T-0001): return the uptime",
      output: { ...full.builder[0].output, summary: "Added the uptime." },
    };
    const script = {
      ...full,
      builder: [full.builder[0], fix],
      securityReviewer: [full.securityReviewer[0], full.securityReviewer[0]],
      codeReviewer: [full.codeReviewer[0], full.codeReviewer[0]],
      riskClassifier: [full.riskClassifier[0], full.riskClassifier[0]],
    };
    const scriptPath = join(base, "script.json");
    writeFileSync(scriptPath, JSON.stringify(script));
    env = {
      APPTORIA_HOME: join(base, "home"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      APPTORIA_FAKE_SCRIPT: scriptPath,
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

  function io(options: { tty?: boolean; input?: string } = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const stdin = new PassThrough();
    stdin.end(options.input ?? "");
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env,
      homeDir: base,
      factoryRoot: base,
      stdin,
      isTTY: options.tty ?? false,
    };
    return { out, err, io: value, text: () => out.join("\n"), errText: () => err.join("\n") };
  }

  it("a task at human_review prints the review hints", async () => {
    const c = io({ tty: true, input: "\n\n" });
    expect(await run(["task", "add a health endpoint", "--repo", repo], c.io)).toBe(0);
    expect(c.text()).toContain("T-0001 is human_review: Risk medium: ");
    expect(c.text()).toContain(`Run: ${PREFIX} review T-0001`);
    expect(c.text()).toContain(
      `Then: ${PREFIX} approve T-0001 to merge it into the default branch, or ${PREFIX} reject T-0001 --comments "<what to change>"`,
    );
  });

  it("review shows the change, the rounds, the risk line, and the decision commands", async () => {
    const c = io();
    expect(await run(["review", "T-0001"], c.io)).toBe(0);
    const text = c.text();
    // Milestone 8 item 32: review shows the title that follows the approved plan.
    expect(text).toMatch(/^T-0001 {2}\S/);
    expect(text).not.toMatch(/^T-0001 {2}Add a health endpoint/);
    expect(text).toContain("Goal: ");
    expect(text).toContain(`Branch: ${BRANCH}`);
    expect(text).toMatch(/Changes: 2 files, \+\d+ -0/);
    expect(text).toContain("src/health.mjs");
    expect(text).toContain("  Round 1");
    expect(text).toContain("    security: completed, no findings");
    expect(text).toContain("    verdict: approve by rule.");
    expect(text).toContain("Backlog: 0 items");
    expect(text).toMatch(/Spent: \$\d+\.\d\d of \$8\.00/);
    expect(text).toContain("Risk: medium\n  Rules: medium\n");
    expect(text).toContain(
      "    M5 The change touches a file outside copy, styles, UI, assets, and tests: src/health.mjs",
    );
    expect(text).toContain("  Model: low\n");
    expect(text).toContain("  Gate: action_required: the change is medium risk");
    expect(text).toContain(`log --oneline`);
    expect(text).toContain(`Approve and merge into the default branch: ${PREFIX} approve T-0001`);
    expect(text).toContain(`Send it back to the builder: ${PREFIX} reject T-0001 --comments`);
    expect(text).not.toContain("diff --git");

    const withDiff = io();
    expect(await run(["review", "T-0001", "--diff"], withDiff.io)).toBe(0);
    expect(withDiff.text()).toContain("diff --git");

    const json = io();
    expect(await run(["review", "T-0001", "--json"], json.io)).toBe(0);
    const parsed = JSON.parse(json.text()) as { risk: string; branch: string; rounds: unknown[] };
    expect(parsed).toMatchObject({
      risk: { final: "medium" },
      gate: { conclusion: "action_required" },
      branch: BRANCH,
    });
    expect(parsed.rounds).toHaveLength(1);

    const missing = io();
    expect(await run(["review", "T-0099"], missing.io)).toBe(1);
    expect(missing.errText()).toContain("T-0099 not found");
  });

  it("reject and approve refuse bad usage with exit 1", async () => {
    const none = io();
    expect(await run(["reject", "T-0001"], none.io)).toBe(1);
    expect(none.errText()).toContain("Missing the comments");
    const both = io();
    const file = join(base, "empty.txt");
    writeFileSync(file, "\n");
    expect(
      await run(["reject", "T-0001", "--comments", "x", "--comments-file", file], both.io),
    ).toBe(1);
    expect(both.errText()).toContain("not both");
    const empty = io();
    expect(await run(["reject", "T-0001", "--comments-file", file], empty.io)).toBe(1);
    expect(empty.errText()).toContain("needs comments");
    const unknown = io();
    expect(await run(["approve", "T-0099"], unknown.io)).toBe(1);
    expect(unknown.errText()).toContain("T-0099 not found");
  });

  it("reject sends the change back, the fix is reviewed again, and it waits at human_review", async () => {
    const file = join(base, "comments.txt");
    writeFileSync(file, "﻿Return the uptime too.\r\n\r\nKeep the status field.\r\n");
    const c = io();
    expect(await run(["reject", "T-0001", "--comments-file", file], c.io)).toBe(0);
    expect(c.text()).toContain("Sent T-0001 back to the builder with your comments");
    expect(c.text()).toContain("T-0001 is human_review: Risk ");
    const verdict = JSON.parse(
      readFileSync(
        join(env.APPTORIA_HOME as string, "runs", "T-0001", "05-approve", "verdict-2.json"),
        "utf8",
      ),
    );
    expect(verdict).toMatchObject({
      decidedBy: "operator",
      changes: [
        { instruction: "Return the uptime too." },
        { instruction: "Keep the status field." },
      ],
    });
    expect(git(repo, "log", "--format=%s", `main..${BRANCH}`)).toContain("fix: return the uptime");
  });

  it("approve refuses a main tree with modified tracked files (exit 2), then merges", async () => {
    writeFileSync(join(repo, "package.json"), "{}\n");
    const refused = io();
    expect(await run(["approve", "T-0001"], refused.io)).toBe(2);
    expect(refused.errText()).toContain("Not merged. T-0001 stays at human_review:");
    expect(refused.errText()).toContain("Commit, stash, or discard");
    const status = io();
    expect(await run(["status", "T-0001"], status.io)).toBe(0);
    expect(status.text()).toContain("State: human_review: Approve refused (dirty):");
    git(repo, "checkout", "--", "package.json");

    const c = io();
    expect(await run(["approve", "T-0001", "--comments", "Ship it."], c.io)).toBe(0);
    expect(c.out[0]).toBe("Risk: medium");
    expect(c.text()).toMatch(/T-0001 is merged into main \([0-9a-f]{12}\)\. Nothing was pushed\./);
    expect(c.text()).toContain("T-0001 is done");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge: Add a health endpoint");
    expect(git(repo, "branch", "--list", BRANCH)).toBe("");
    expect(
      existsSync(join(env.APPTORIA_HOME as string, "runs", "T-0001", "06-risk", "decision.json")),
    ).toBe(true);

    const again = io();
    expect(await run(["approve", "T-0001"], again.io)).toBe(1);
    expect(again.errText()).toContain("not waiting for your review (state done)");
    const reject = io();
    expect(await run(["reject", "T-0001", "--comments", "x"], reject.io)).toBe(1);
  });
});
