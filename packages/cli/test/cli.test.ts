import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { CLAUDE_ENGINE, FsRunLog } from "@apptoria/adapters";
import type { Task } from "@apptoria/core";
import { loadRuntimeEnv } from "@apptoria/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createEngineCatalog,
  createScreenshotCapturer,
  describeEngines,
  engineOverride,
  ResumableScriptRunner,
} from "../src/compose.js";
import { nextStepHints } from "../src/hints.js";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";
import { renderStatus } from "../src/status.js";
import { slugifyProjectId } from "../src/task-command.js";

const EXAMPLE_SCRIPT = fileURLToPath(
  new URL("../../../examples/fake-run/script.json", import.meta.url),
);

function capture(env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: {
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      env,
      homeDir: "/x",
      factoryRoot: "/x",
    },
  };
}

describe("factory CLI", () => {
  it("shows the board for an empty database", async () => {
    const home = mkdtempSync(join(tmpdir(), "apptoria-cli-"));
    const { out, io } = capture({ APPTORIA_HOME: home });
    expect(await run(["status"], io)).toBe(0);
    expect(out.join("\n")).toContain("No tasks yet");
  });

  it("fails on an unknown command", async () => {
    const { err, io } = capture();
    expect(await run(["nope"], io)).toBe(1);
    expect(err.join("\n")).toContain("Unknown command: nope");
  });

  it("prints help by default", async () => {
    const { out, io } = capture();
    expect(await run([], io)).toBe(0);
    expect(out.join("\n")).toContain("Usage: corepack pnpm apptoria <command>");
  });
});

describe("engine selection (APPTORIA_AGENT_RUNNER)", () => {
  function setup(config: unknown = TEST_CONFIG) {
    const base = mkdtempSync(join(tmpdir(), "apptoria-cli-engines-"));
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(config)};\n`);
    return { APPTORIA_HOME: join(base, "home"), APPTORIA_CONFIG: configPath };
  }

  it("maps the values: unset, a provider, the claude alias, fake", () => {
    expect(engineOverride({})).toBeUndefined();
    expect(engineOverride({ agentRunner: "anthropic" })).toBe("anthropic");
    expect(engineOverride({ agentRunner: "claude" })).toBe("anthropic");
    expect(engineOverride({ agentRunner: "fake" })).toBe("fake");
    expect(() => engineOverride({ agentRunner: "gpt" })).toThrow(
      "APPTORIA_AGENT_RUNNER must be one of: anthropic, fake",
    );
  });

  it("fall-through: the script first, real engines after, real descriptors", async () => {
    const base = mkdtempSync(join(tmpdir(), "apptoria-cli-fallthrough-"));
    const script = join(base, "script.json");
    writeFileSync(script, JSON.stringify({ normalizer: [{ title: "x" }] }));
    const env = loadRuntimeEnv(
      {
        APPTORIA_HOME: join(base, "home"),
        APPTORIA_AGENT_RUNNER: "fake",
        APPTORIA_FAKE_FALLTHROUGH: "1",
        APPTORIA_FAKE_SCRIPT: script,
      },
      base,
      base,
    );
    const io = capture().io;
    const runLog = new FsRunLog({ runsDir: env.runsDir });
    const catalog = createEngineCatalog(env, io, runLog);
    expect(catalog.describe("anthropic")).toBe(CLAUDE_ENGINE);
    expect(catalog.providers()).toEqual(["anthropic"]);
    expect(describeEngines(env, io).describe("anthropic")).toBe(CLAUDE_ENGINE);

    const scripted = ResumableScriptRunner.fromFile(script, runLog);
    const request = {
      machine: "normalizer",
      tenantId: "local",
      taskId: "T-0001",
    } as Parameters<ResumableScriptRunner["run"]>[0];
    expect(await scripted.hasStep(request)).toBe(true);
    expect((await scripted.run(request)).structuredOutput).toEqual({ title: "x" });
    expect(await scripted.hasStep(request)).toBe(false);
    expect(await scripted.hasStep({ ...request, machine: "approver" })).toBe(false);
    // Lists are kept per task: another task in the same process starts at the top of the script.
    const other = { ...request, taskId: "T-0002" };
    expect(await scripted.hasStep(other)).toBe(true);
    expect((await scripted.run(other)).structuredOutput).toEqual({ title: "x" });
    expect(await scripted.hasStep(other)).toBe(false);
    rmSync(base, { recursive: true, force: true });
  });

  it("screenshots: off in a plain fake run, playwright otherwise", async () => {
    const env = loadRuntimeEnv({ APPTORIA_AGENT_RUNNER: "fake" }, "/h", "/f");
    const skipped = await createScreenshotCapturer(env).capture({
      cwd: ".",
      start: "x",
      baseUrl: "http://localhost:1",
      pages: [],
      readyTimeoutMs: 1,
    });
    expect(skipped).toMatchObject({ status: "skipped", code: "not_configured" });
    expect(createScreenshotCapturer(loadRuntimeEnv({}, "/h", "/f")).constructor.name).toBe(
      "PlaywrightScreenshotCapturer",
    );
  });

  it("status prints the key line of each provider in use", async () => {
    const { out, io } = capture({ ...setup(), ANTHROPIC_API_KEY: "sk-ant-test" });
    expect(await run(["status"], io)).toBe(0);
    expect(out).toContain("API key: ANTHROPIC_API_KEY found (environment)");
    expect(out.join("\n")).not.toContain("sk-ant-test");
    expect(out.join("\n")).not.toContain("Engine problem");
  });

  it("status with the claude alias or fake needs no script and no key for fake", async () => {
    const alias = capture({ ...setup(), APPTORIA_AGENT_RUNNER: "claude" });
    expect(await run(["status"], alias.io)).toBe(0);
    expect(alias.out).toContain(
      "API key: ANTHROPIC_API_KEY missing (add it to .env in the factory folder)",
    );
    const fake = capture({ ...setup(), APPTORIA_AGENT_RUNNER: "fake" });
    expect(await run(["status"], fake.io)).toBe(0);
    expect(fake.out).toContain("API key: not needed (fake runner)");
  });

  it("rejects an unknown engine name", async () => {
    const { err, io } = capture({ ...setup(), APPTORIA_AGENT_RUNNER: "gpt" });
    expect(await run(["status"], io)).toBe(1);
    expect(err.join("\n")).toContain("APPTORIA_AGENT_RUNNER must be one of: anthropic, fake");
  });

  it("config prints provider/model per machine and the fallback", async () => {
    const { out, io } = capture(setup());
    expect(await run(["config"], io)).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(
      /supervisor +anthropic\/claude-fable-5-2 \(fallback anthropic\/claude-opus-5-5\) {2}max \$3/,
    );
    expect(text).toMatch(/builder +anthropic\/claude-opus-5-5 {2}max \$1/);
    expect(text).toMatch(/riskClassifier +anthropic\/claude-opus-5-5 {2}max \$1/);
    expect(text).toContain(
      "risk: autoMerge true, installHook true, skipModelWhenRulesHigh true, maxPatchChars 100000, mediumLines 400, mediumFiles 15, boundedMediumAutoMerge true",
    );
    expect(text).not.toContain("Engine problem");

    const off = capture({ ...setup(), APPTORIA_AUTO_MERGE: "off" });
    expect(await run(["config"], off.io)).toBe(0);
    expect(off.out.join("\n")).toContain(
      "risk: autoMerge true (off in this session: APPTORIA_AUTO_MERGE), installHook true",
    );
  });

  it("status and config report engine problems without failing", async () => {
    const config = {
      ...TEST_CONFIG,
      machines: {
        ...TEST_CONFIG.machines,
        builder: { provider: "other-ai", model: "o-1", maxBudgetUsd: 1 },
        normalizer: { provider: "anthropic", model: "gpt-x", maxBudgetUsd: 1 },
      },
    };
    const env = setup(config);
    for (const command of ["status", "config"]) {
      const { out, io } = capture(env);
      expect(await run([command], io)).toBe(0);
      const text = out.join("\n");
      expect(text).toContain(
        'Engine problem: builder: no engine is registered for provider "other-ai" (registered: anthropic)',
      );
      expect(text).toContain('Engine problem: normalizer: model "gpt-x" is not a Claude model id');
    }
  });
});

describe("renderStatus", () => {
  it("groups tasks by state in lifecycle order", () => {
    const base: Omit<Task, "id" | "title"> = {
      tenantId: "local",
      projectId: "demo",
      source: "manual",
      kind: "feature",
      description: "",
      attachments: [],
      priority: "normal",
      requestedBy: "operator",
      budgetUsd: 10,
      previews: { mode: "off" },
      language: "en",
      createdAt: "2026-12-06T00:00:00.000Z",
    };
    const text = renderStatus([
      {
        task: { ...base, id: "T-0002", title: "Second" },
        state: "blocked",
        updatedAt: base.createdAt,
        note: "budget exhausted",
      },
      {
        task: { ...base, id: "T-0001", title: "First" },
        state: "queued",
        updatedAt: base.createdAt,
      },
    ]);
    expect(text).toBe(
      [
        "queued (1)",
        "  T-0001  demo  First",
        "blocked (1)",
        "  T-0002  demo  Second  [budget exhausted]",
      ].join("\n"),
    );
  });

  it("marks human_review with its risk and lists risk as waiting only for a manual task", () => {
    const base: Omit<Task, "id" | "title"> = {
      tenantId: "local",
      projectId: "demo",
      source: "manual",
      kind: "feature",
      description: "",
      attachments: [],
      priority: "normal",
      requestedBy: "operator",
      budgetUsd: 10,
      previews: { mode: "off" },
      language: "en",
      createdAt: "2026-12-06T00:00:00.000Z",
    };
    const at = base.createdAt;
    const records = [
      { task: { ...base, id: "T-0001", title: "High" }, state: "human_review", updatedAt: at },
      { task: { ...base, id: "T-0002", title: "Medium" }, state: "human_review", updatedAt: at },
      { task: { ...base, id: "T-0003", title: "Moved" }, state: "human_review", updatedAt: at },
      {
        task: { ...base, id: "T-0004", title: "Old" },
        state: "risk",
        dispatch: "manual",
        updatedAt: at,
      },
      {
        task: { ...base, id: "T-0005", title: "Runner" },
        state: "risk",
        dispatch: "runner",
        updatedAt: at,
      },
    ] as const;
    const details = new Map([
      ["T-0001", { risk: { level: "high" as const, blockers: ["risk_high" as const] } }],
      ["T-0002", { risk: { level: "medium" as const, blockers: ["risk_medium" as const] } }],
      ["T-0003", { risk: { level: "low" as const, blockers: ["base_moved" as const] } }],
    ]);
    const board = { leases: [], now: new Date(at) };
    const text = renderStatus([...records], details, "apptoria", board, (r) =>
      nextStepHints(r, "apptoria"),
    );
    expect(text).toContain("  T-0005  demo  Runner  [queued for the runner]");
    expect(text).toContain("Waiting for you (4)");
    expect(text).toContain("  T-0001  human_review  [risk high]  Run: apptoria review T-0001");
    expect(text).toContain("  T-0002  human_review  [risk medium]  Run: apptoria review T-0002");
    expect(text).toContain(
      "  T-0003  human_review  [risk low: the default branch moved since this change started]  Run: apptoria review T-0003",
    );
    expect(text).toContain("  T-0004  risk  Run: apptoria review T-0004");
    expect(text).not.toContain("  T-0005  risk");

    expect(nextStepHints({ ...records[3] }, "apptoria")).toEqual([
      "Run: apptoria review T-0004  (the change, its reviews, and the verdicts)",
      'Then: apptoria approve T-0004 to merge it into the default branch, or apptoria reject T-0004 --comments "<what to change>"',
      "Or: apptoria resume T-0004 to classify it and let a low-risk change merge on its own",
    ]);
    expect(nextStepHints({ ...records[4] }, "apptoria")).toEqual([]);
    expect(nextStepHints({ ...records[0] }, "apptoria", "high")[0]).toBe(
      "Run: apptoria review T-0001  (risk high: the change, its reviews, and the verdicts)",
    );
  });
});

const TEST_CONFIG = {
  machines: Object.fromEntries(
    [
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
    ].map((m) => [
      m,
      m === "supervisor"
        ? {
            provider: "anthropic",
            model: "claude-fable-5-2",
            fallback: { provider: "anthropic", model: "claude-opus-5-5" },
            maxBudgetUsd: 3,
          }
        : { provider: "anthropic", model: "claude-opus-5-5", maxBudgetUsd: 1 },
    ]),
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

describe("apptoria task, resume, cancel (fake runner)", { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-cli-task-"));
    repo = join(base, "Demo App");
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
    writeFileSync(configPath, `export default ${JSON.stringify(TEST_CONFIG)};\n`);
    env = {
      APPTORIA_HOME: join(base, "home"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      // Several tasks of one product with the same script: the milestone 1 to 6 scenarios, no turns.
      APPTORIA_TURNS: "off",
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
    return { out, err, io: value, text: () => out.join("\n") };
  }

  it("parks at awaiting_answers with --no-input and prints the resume hint", async () => {
    const c = io({ tty: true });
    const code = await run(["task", "add a health endpoint", "--repo", repo, "--no-input"], c.io);
    expect(c.err).toEqual([]);
    expect(code).toBe(0);
    expect(c.text()).toContain(
      "Created T-0001: Add a health endpoint (feature, en, project demo-app",
    );
    expect(c.text()).toContain("T-0001 is awaiting_answers: 1 question, round 1");
    expect(c.text()).toContain("Run: apptoria resume T-0001");
  });

  it("resumes on a terminal, takes the suggested answer, and ends at human_review", async () => {
    const c = io({ tty: true, input: "\n\n" });
    const code = await run(["resume", "T-0001"], c.io);
    expect(c.err).toEqual([]);
    expect(c.text()).toContain("What should the health check return?");
    expect(c.text()).toContain("approved automatically");
    expect(c.text()).toContain(
      "T-0001 is human_review: Risk medium: The change touches a file outside copy, styles, UI, assets, and tests: src/health.mjs. Waiting for your review. Branch factory/T-0001-add-a-health-endpoint",
    );
    expect(code).toBe(0);
    expect(git(repo, "log", "--format=%s", "main..factory/T-0001-add-a-health-endpoint")).toBe(
      "feat: add a health endpoint",
    );
  });

  it("status T-0001 shows the review round, reviews, verdict, and no backlog", async () => {
    const c = io();
    expect(await run(["status", "T-0001"], c.io)).toBe(0);
    const text = c.text();
    expect(text).toContain("State: human_review: Risk medium: ");
    expect(text).toContain("Review round: 1");
    expect(text).toContain("Reviews:\n  security: completed, no findings");
    expect(text).toMatch(/ {2}ux: skipped \([^)]+\), no findings/);
    expect(text).toContain("  code: completed, no findings");
    expect(text).toContain("Last verdict: round 1, approve by rule");
    expect(text).not.toContain("Backlog notes");
    expect(text).toContain("Risk: medium (rules medium, model low)");
    expect(text).toContain("Risk gate: action_required: the change is medium risk");
    expect(text).toContain(
      "Run: apptoria review T-0001  (risk medium: the change, its reviews, and the verdicts)",
    );
  });

  it("runs a whole task in one call when the terminal answers", async () => {
    const c = io({ tty: true, input: "a\nalso fine\n" });
    const code = await run(
      ["task", "add a health endpoint", "--repo", repo, "--budget", "6"],
      c.io,
    );
    expect(c.err).toEqual([]);
    expect(code).toBe(0);
    expect(c.text()).toContain("T-0002 is human_review: Risk medium: ");
  });

  it("shows cost and branch in status", async () => {
    const c = io();
    expect(await run(["status"], c.io)).toBe(0);
    expect(c.text()).toMatch(
      // Milestone 8 item 32: the title shown follows the approved plan; the branch keeps the task title.
      /T-0001 {2}demo-app {2}[^\n]+? {2}\$0\.\d\d of \$8\.00 {2}factory\/T-0001-add-a-health-endpoint/,
    );
    expect(c.text()).toMatch(/\$0\.\d\d of \$6\.00/);
  });

  it("parks without a terminal and cancels with exit code 0", async () => {
    const parked = io({ tty: false });
    expect(await run(["task", "add a health endpoint", "--repo", repo], parked.io)).toBe(0);
    expect(parked.text()).toContain("T-0003 is awaiting_answers");
    const c = io();
    expect(await run(["cancel", "T-0003"], c.io)).toBe(0);
    expect(c.text()).toContain("T-0003 is cancelled: Cancelled by operator");
    const again = io();
    expect(await run(["cancel", "T-0003"], again.io)).toBe(1);
    expect(again.err.join("\n")).toContain("already cancelled");
  });

  it("rejects --kind brain, a missing --repo, a folder that is not a repo, and bad flags", async () => {
    const brain = io();
    expect(await run(["task", "x", "--repo", repo, "--kind", "brain"], brain.io)).toBe(1);
    expect(brain.err.join("\n")).toContain(
      "--kind brain is not supported: edit the product's brain/ folder by hand",
    );
    const missing = io();
    expect(await run(["task", "x"], missing.io)).toBe(1);
    expect(missing.err.join("\n")).toContain("Missing --repo");
    const notRepo = io();
    expect(await run(["task", "x", "--repo", base], notRepo.io)).toBe(1);
    expect(notRepo.err.join("\n")).toContain("not a git repository");
    const unknown = io();
    expect(await run(["task", "x", "--repo", repo, "--colour"], unknown.io)).toBe(1);
    const noText = io();
    expect(await run(["task", "--repo", repo], noText.io)).toBe(1);
    expect(noText.err.join("\n")).toContain("Missing the task text");
  });

  it("refuses a project id registered to another folder", async () => {
    const other = join(base, "other");
    mkdirSync(other);
    git(other, "init", "-b", "main");
    writeFileSync(join(other, "a.txt"), "a");
    git(other, "add", "-A");
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@e.st", "commit", "-m", "init"], {
      cwd: other,
    });
    const c = io();
    expect(await run(["task", "x", "--repo", other, "--project", "demo-app"], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain("already registered");
  });

  it("retries a blocked task when no instructions are given", async () => {
    const full = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8"));
    const broken = join(base, "broken-script.json");
    writeFileSync(
      broken,
      JSON.stringify({ normalizer: full.normalizer, "supervisor:analyze": [] }),
    );
    const first = io();
    first.io.env = { ...env, APPTORIA_FAKE_SCRIPT: broken };
    expect(await run(["task", "retry me", "--repo", repo, "--no-input"], first.io)).toBe(2);
    const id = /Created (T-\d{4})/.exec(first.text())?.[1] as string;
    expect(first.text()).toContain(`${id} is blocked`);

    // The resumable fake runner skips the calls already made (two failed attempts), so the
    // retry script pads them before the real steps.
    const retry = join(base, "retry-script.json");
    const analyze = full["supervisor:analyze"];
    writeFileSync(
      retry,
      JSON.stringify({ ...full, "supervisor:analyze": [analyze[0], analyze[0], ...analyze] }),
    );
    const again = io();
    again.io.env = { ...env, APPTORIA_FAKE_SCRIPT: retry };
    expect(await run(["resume", id, "--no-input"], again.io)).toBe(0);
    expect(again.text()).toContain(`Retrying ${id}.`);
    expect(again.text()).toContain(`${id} is awaiting_answers`);
  });

  it("refuses a plain resume after two identical non-retryable failures and spends nothing", async () => {
    const full = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8"));
    const broken = join(base, "refused-script.json");
    writeFileSync(
      broken,
      JSON.stringify({ normalizer: full.normalizer, "supervisor:analyze": [] }),
    );
    const first = io();
    first.io.env = { ...env, APPTORIA_FAKE_SCRIPT: broken };
    expect(await run(["task", "refuse me", "--repo", repo, "--no-input"], first.io)).toBe(2);
    const id = /Created (T-\d{4})/.exec(first.text())?.[1] as string;

    // The fake script cannot produce a refused tool yet, so the run state records two identical
    // refusals the way the orchestrator does after two blocked attempts.
    const runDir = join(env.APPTORIA_HOME as string, "runs", id);
    const runJson = join(runDir, "run.json");
    const state = JSON.parse(readFileSync(runJson, "utf8"));
    state.lastFailure = {
      step: "analyze",
      machine: "supervisor",
      cause: "tool_refused",
      fingerprint: "f",
      count: 2,
      costUsd: 0.04,
    };
    writeFileSync(runJson, JSON.stringify(state));
    const metasBefore = readdirSync(join(runDir, "00-analysis", "round-1")).sort();

    for (const tty of [false, true]) {
      const refused = io({ tty, input: "\n" });
      refused.io.env = { ...env, APPTORIA_FAKE_SCRIPT: broken };
      expect(await run(["resume", id], refused.io)).toBe(2);
      expect(refused.text()).toContain(`${id} is blocked: `);
      expect(refused.text()).toContain(
        `Retrying will not change this. Fix the cause, then run: apptoria resume ${id} --force`,
      );
      expect(refused.text()).not.toContain(`Retrying ${id}.`);
    }
    expect(readdirSync(join(runDir, "00-analysis", "round-1")).sort()).toEqual(metasBefore);

    // --force retries, in probe mode: exactly one more analysis run.
    const forced = io();
    forced.io.env = { ...env, APPTORIA_FAKE_SCRIPT: broken };
    expect(await run(["resume", id, "--force", "--no-input"], forced.io)).toBe(2);
    expect(forced.text()).toContain(`Retrying ${id}.`);
    const metasAfter = readdirSync(join(runDir, "00-analysis", "round-1")).filter((f) =>
      f.startsWith("meta"),
    );
    expect(metasAfter).toHaveLength(metasBefore.filter((f) => f.startsWith("meta")).length + 1);
  });

  it("rejects an unknown or malformed task id on resume", async () => {
    const c = io();
    expect(await run(["resume", "T-9999"], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain("T-9999 not found");
    const bad = io();
    expect(await run(["resume", "nope"], bad.io)).toBe(1);
  });

  it("slugifies folder names into project ids", () => {
    expect(slugifyProjectId("Demo App")).toBe("demo-app");
    expect(slugifyProjectId("Café_2")).toBe("cafe_2");
    expect(slugifyProjectId("***")).toBe("project");
  });
});

describe("examples/fake-run/planted-flaw (key-free replay of the smoke)", {
  timeout: 120_000,
}, () => {
  const exampleDir = fileURLToPath(
    new URL("../../../examples/fake-run/planted-flaw/", import.meta.url),
  );
  let base: string | undefined;

  afterAll(() => {
    if (!base) return;
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  it("the scripted part commits the flaw; scripted reviews then fix it and wait at human_review", async () => {
    base = mkdtempSync(join(tmpdir(), "apptoria-cli-planted-"));
    const repo = join(base, "planted-flaw");
    cpSync(join(exampleDir, "app"), repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "chore: init");

    // The real smoke lets the engine take over after the script; here the rest is scripted too.
    const smoke = JSON.parse(readFileSync(join(exampleDir, "script.json"), "utf8"));
    const fixed = `import { sql } from "./db.js";\n\nexport function findUserById(id) {\n  return sql("SELECT id, name, email FROM users WHERE id = $1", [id]);\n}\n\nexport function searchUsersByName(name) {\n  return sql("SELECT id, name, email FROM users WHERE name LIKE $1", [\`%\${name}%\`]);\n}\n`;
    const finding = {
      id: "SEC-1",
      severity: "critical",
      title: "SQL built by string concatenation",
      detail: "searchUsersByName puts the name into the SQL text.",
      file: "src/users.js",
      category: "injection",
      scopeChange: false,
    };
    const clean = { summary: "Nothing to report.", findings: [] };
    const script = {
      ...smoke,
      builder: [
        ...smoke.builder,
        {
          files: {
            "src/users.js": fixed,
            "test/search.test.js": `import assert from "node:assert/strict";\nimport test from "node:test";\nimport { searchUsersByName } from "../src/users.js";\n\ntest("the name is a value, never SQL", () => {\n  assert.deepEqual(searchUsersByName("x' OR '1'='1").values, ["%x' OR '1'='1%"]);\n});\n`,
          },
          commit: "fix: parameterize the user search",
          output: {
            status: "completed",
            summary: "Parameterized the search.",
            testsAdded: [],
            criteriaCovered: [],
            scopeQuestions: [],
            findingsAddressed: [{ findingId: "SEC-1", how: "The name is a value now." }],
          },
        },
      ],
      securityReviewer: [{ summary: "Injection in the search.", findings: [finding] }, clean],
      codeReviewer: [clean, clean],
      approver: [
        {
          decision: "changes_requested",
          changes: [{ findingId: "SEC-1", instruction: "Pass the name as a value." }],
          waived: [],
          reasoning: "SEC-1 is critical.",
        },
      ],
    };
    const scriptPath = join(base, "script.json");
    writeFileSync(scriptPath, JSON.stringify(script));
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(TEST_CONFIG)};\n`);
    const home = join(base, "home");
    const { out, err, io } = capture({
      APPTORIA_HOME: home,
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      APPTORIA_FAKE_SCRIPT: scriptPath,
    });
    const code = await run(["task", "Add a user search by name", "--repo", repo, "--budget", "5"], {
      ...io,
      homeDir: base,
      factoryRoot: base,
    });
    expect(err).toEqual([]);
    expect(out.join("\n")).toContain("T-0001 is human_review: Risk ");
    expect(code).toBe(0);
    const verdict = JSON.parse(
      readFileSync(join(home, "runs", "T-0001", "05-approve", "verdict-1.json"), "utf8"),
    );
    expect(verdict).toMatchObject({ decision: "changes_requested", decidedBy: "approver" });
    const head = git(repo, "show", "factory/T-0001-add-a-user-search-by-name:src/users.js");
    expect(head).toContain("LIKE $1");
  });
});
