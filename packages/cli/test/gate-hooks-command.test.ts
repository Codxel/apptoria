import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { FsRunLog } from "@apptoria/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

/**
 * `apptoria gate` and `apptoria hooks` in process (milestone 4 design 8.4, section 9, 13), over a
 * data folder prepared by one fake run that stops at `human_review` (risk medium, not cleared).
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

const PREFIX = "corepack pnpm apptoria";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("apptoria gate and apptoria hooks (in process)", { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let home: string;
  let noHooks: string;
  let env: Record<string, string>;
  let branch: string;
  let head: string;

  beforeAll(async () => {
    base = mkdtempSync(join(tmpdir(), "apptoria-gate-"));
    repo = join(base, "demo-app");
    home = join(base, "home");
    noHooks = join(base, "no-hooks");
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
    // The example script without its question.
    const script = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8")) as Record<string, unknown[]>;
    const answered = script["supervisor:analyze"]?.[1] as { points: { id: string }[] };
    answered.points = answered.points.filter((p) => p.id !== "P4");
    script["supervisor:analyze"] = [answered];
    const scriptPath = join(base, "script.json");
    writeFileSync(scriptPath, JSON.stringify(script));
    env = {
      APPTORIA_HOME: home,
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      APPTORIA_FAKE_SCRIPT: scriptPath,
      npm_lifecycle_event: "apptoria",
      COREPACK_ROOT: "/corepack",
    };
    const c = io();
    const code = await run(
      ["task", "add a health endpoint", "--repo", repo, "--no-input", "--foreground"],
      c.io,
    );
    expect(c.text()).toContain("T-0001 is human_review");
    expect(code).toBe(0);
    const [line] = git(
      repo,
      "for-each-ref",
      "--format=%(refname:short) %(objectname)",
      "refs/heads/factory/",
    ).split("\n");
    [branch, head] = (line as string).split(" ") as [string, string];
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  function io(options: { cwd?: string; extraEnv?: Record<string, string> } = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ...env, ...options.extraEnv },
      homeDir: base,
      factoryRoot: base,
      isTTY: false,
      ...(options.cwd ? { cwd: options.cwd } : {}),
    };
    return { io: value, text: () => out.join("\n"), errText: () => err.join("\n") };
  }

  const gateArgs = (hook: string, extra: string[] = []) => [
    "gate",
    "--hook",
    hook,
    "--tenant",
    "local",
    "--project",
    "demo-app",
    "--prefix",
    PREFIX,
    ...extra,
  ];

  /** `apptoria gate` as `pre-merge-commit` runs it for a merge of `sha` into the current branch. */
  async function preMerge(sha: string, extra: string[] = [], cwd = repo) {
    const c = io({ cwd, extraEnv: { [`GITHEAD_${sha}`]: "theirs" } });
    const code = await run(gateArgs("pre-merge-commit", extra), c.io);
    return { code, err: c.errText(), out: c.text() };
  }

  it("the first task installed the hooks; status, remove, --print, and install", async () => {
    const hooks = join(repo, ".git", "hooks");
    expect(readFileSync(join(hooks, "pre-merge-commit"), "utf8")).toContain(
      "--tenant 'local' --project 'demo-app' --prefix 'corepack pnpm apptoria'",
    );

    let c = io();
    expect(await run(["hooks", "status"], c.io)).toBe(0);
    expect(c.text()).toContain(`demo-app: installed  ${hooks}`);

    c = io();
    expect(await run(["hooks", "install"], c.io)).toBe(1);

    c = io();
    expect(await run(["hooks", "remove", "--all"], c.io)).toBe(0);
    expect(c.text()).toContain("demo-app: removed pre-merge-commit, post-merge from");
    expect(existsSync(join(hooks, "pre-merge-commit"))).toBe(false);

    c = io();
    expect(await run(["hooks", "status", "demo-app"], c.io)).toBe(0);
    expect(c.text()).toContain("demo-app: not installed");
    expect(c.text()).toContain(`Run: ${PREFIX} hooks install demo-app`);

    c = io();
    expect(await run(["hooks", "install", "demo-app", "--print"], c.io)).toBe(0);
    expect(c.text()).toContain("--- pre-merge-commit ---");
    expect(c.text()).toContain("#!/bin/sh");
    expect(c.text()).toContain("gate --hook post-merge --tenant 'local' --project 'demo-app'");
    expect(existsSync(join(hooks, "pre-merge-commit"))).toBe(false);
    expect(existsSync(join(hooks, "post-merge"))).toBe(false);

    c = io();
    expect(await run(["hooks", "install", "demo-app"], c.io)).toBe(0);
    expect(c.text()).toContain(`demo-app: installed in ${hooks}`);
    c = io();
    expect(await run(["hooks", "install", "--all"], c.io)).toBe(0);
    expect(c.text()).toContain("demo-app: current");

    git(repo, "config", "core.hooksPath", ".husky");
    c = io();
    expect(await run(["hooks", "install", "--all"], c.io)).toBe(2);
    expect(c.text()).toContain("demo-app: foreign_hooks_path");
    expect(c.text()).toContain(`Run: ${PREFIX} hooks install demo-app --print`);
    git(repo, "config", "--unset", "core.hooksPath");

    c = io();
    expect(await run(["hooks", "status", "nope"], c.io)).toBe(1);
    expect(c.errText()).toContain("Unknown project: nope");
  });

  it("gate refuses a merge of an uncleared task branch into the default branch (exit 2)", async () => {
    const result = await preMerge(head);
    expect(result.code).toBe(2);
    expect(result.err).toContain("ApptorIA risk gate: this merge is refused.");
    expect(result.err).toContain(`T-0001 (${branch}): risk medium, not approved.`);
    expect(result.err).toContain(`Review it:    ${PREFIX} review T-0001`);
    expect(result.err).toContain(`Approve it:   ${PREFIX} approve T-0001`);
    expect(result.err).toContain("Run now:  git merge --abort");
    expect(result.err).not.toMatch(/riskClassifier|claude-opus/);
  });

  it("gate refuses a task of another project or tenant", async () => {
    const c = io({ cwd: repo, extraEnv: { [`GITHEAD_${head}`]: "theirs" } });
    const other = gateArgs("pre-merge-commit").map((a) => (a === "demo-app" ? "other" : a));
    expect(await run(other, c.io)).toBe(2);
    expect(c.errText()).toContain("belongs to another product (demo-app)");
    const t = io({ cwd: repo, extraEnv: { [`GITHEAD_${head}`]: "theirs" } });
    const tenant = gateArgs("pre-merge-commit").map((a) => (a === "local" ? "acme" : a));
    expect(await run(tenant, t.io)).toBe(2);
    expect(t.errText()).toContain("T-0001 (");
    expect(t.errText()).toContain("unknown to this factory data folder");
    expect(t.errText()).not.toContain("Review it:");
  });

  it("gate allows what it does not gate: no heads, another branch, the Operator's own branch", async () => {
    let c = io({ cwd: repo });
    expect(await run(gateArgs("pre-merge-commit"), c.io)).toBe(0);
    expect(c.errText()).toBe("");

    // A merge into another branch, in a linked worktree.
    const side = join(base, "side");
    git(
      repo,
      "-c",
      `core.hooksPath=${noHooks}`,
      "worktree",
      "add",
      "-q",
      side,
      "-b",
      "side",
      "main",
    );
    expect((await preMerge(head, [], side)).code).toBe(0);

    // The Operator's own branch.
    git(side, "-c", `core.hooksPath=${noHooks}`, "commit", "-q", "--allow-empty", "-m", "own");
    const own = git(side, "rev-parse", "HEAD");
    expect((await preMerge(own)).code).toBe(0);

    c = io({ cwd: repo });
    expect(await run(["gate", "--hook", "pre-merge-commit"], c.io)).toBe(1);
    expect(c.errText()).toContain("Usage: apptoria gate");
  });

  it("gate allows the head once the Operator approved it, and not another head", async () => {
    const runLog = new FsRunLog({ runsDir: join(home, "runs") });
    const ref = { tenantId: "local", taskId: "T-0001" };
    const decision = {
      schemaVersion: 1,
      taskId: "T-0001",
      decision: "approved",
      decidedBy: "operator",
      role: "operator",
      decidedAt: "2026-12-07T10:00:00.000Z",
      headSha: head,
      risk: null,
    };
    await runLog.writeJson(ref, "06-risk/decision.json", decision, "internal");
    try {
      expect((await preMerge(head)).code).toBe(0);
      await runLog.writeJson(
        ref,
        "06-risk/decision.json",
        { ...decision, headSha: "0".repeat(40) },
        "internal",
      );
      expect((await preMerge(head)).code).toBe(2);
    } finally {
      rmSync(join(home, "runs", "local", "T-0001", "06-risk", "decision.json"), { force: true });
    }
  });

  it("gate as post-merge warns after a fast-forward and records one notice", async () => {
    const before = git(repo, "rev-parse", "main");
    git(repo, "-c", `core.hooksPath=${noHooks}`, "merge", "-q", "--ff-only", branch);
    try {
      const squash = io({ cwd: repo });
      expect(await run(gateArgs("post-merge", ["--squash", "1"]), squash.io)).toBe(0);
      expect(squash.errText()).toBe("");

      const c = io({ cwd: repo });
      expect(await run(gateArgs("post-merge", ["--squash", "0"]), c.io)).toBe(0);
      expect(c.errText()).toContain(`T-0001 (${branch}): risk medium, not approved.`);
      expect(c.errText()).toContain("To undo now: git reset --hard ORIG_HEAD");
      expect(c.errText()).toContain(
        `To keep it and record your approval: ${PREFIX} approve T-0001`,
      );
      const notices = readFileSync(join(home, "runner", "notices.jsonl"), "utf8")
        .split("\n")
        .filter((l) => l.trim())
        .map((l) => JSON.parse(l) as { taskId: string; level: string; message: string });
      expect(notices).toEqual([
        expect.objectContaining({
          taskId: "T-0001",
          level: "warn",
          message: "T-0001 was merged into main by hand without a passing risk gate",
        }),
      ]);
    } finally {
      git(repo, "-c", `core.hooksPath=${noHooks}`, "reset", "-q", "--hard", before);
    }
  });
});
