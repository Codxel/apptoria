import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

/** `apptoria accept` in process with the fake engine (milestone 8 design item 4). */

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

describe("apptoria accept (fake engine)", { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-accept-"));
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
    const full = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8"));
    const script = {
      ...full,
      codeReviewer: [
        {
          summary: "One small remark.",
          findings: [
            {
              id: "CODE-1",
              severity: "low",
              title: "The helper name is short",
              detail: "Consider a longer name.",
              file: "src/health.mjs",
              line: 1,
              scopeChange: false,
            },
          ],
        },
      ],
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
    return { io: value, text: () => out.join("\n"), errText: () => err.join("\n") };
  }

  it("lists, refuses, records, and shows accepted findings", async () => {
    // The example asks one question and shows the plan: Enter takes the suggestions.
    const created = io({ tty: true, input: "\n\n" });
    expect(await run(["task", "add a health endpoint", "--repo", repo], created.io)).toBe(0);
    expect(created.text()).toContain("T-0001 is human_review");

    const list = io();
    expect(await run(["accept", "T-0001"], list.io)).toBe(0);
    expect(list.text()).toContain("Findings of review round 1 of T-0001:");
    expect(list.text()).toMatch(
      /CODE-1\s+low\s+code\s+The helper name is short src\/health\.mjs:1/,
    );
    expect(list.text()).toContain(`Accept: ${PREFIX} accept T-0001 <findingId>...`);

    const noReason = io();
    expect(await run(["accept", "T-0001", "CODE-1"], noReason.io)).toBe(1);
    expect(noReason.errText()).toContain("needs a reason");

    const unknown = io();
    expect(await run(["accept", "T-0001", "CODE-9", "--reason", "x"], unknown.io)).toBe(2);
    expect(unknown.errText()).toContain("Not a finding of review round 1: CODE-9");

    const ok = io();
    expect(await run(["accept", "T-0001", "code-1", "--reason", "Short is fine here"], ok.io)).toBe(
      0,
    );
    expect(ok.text()).toContain('Accepted CODE-1 of review round 1: "Short is fine here"');
    expect(ok.text()).toContain(`Recorded. Approve or send back: ${PREFIX} approve T-0001`);

    const listed = io();
    await run(["accept", "T-0001"], listed.io);
    expect(listed.text()).toContain('[accepted: "Short is fine here"]');

    const review = io();
    expect(await run(["review", "T-0001"], review.io)).toBe(0);
    expect(review.text()).toContain("Accepted by you (1):");
    expect(review.text()).toContain(
      'CODE-1 (round 1) low code The helper name is short: "Short is fine here"',
    );

    const status = io();
    expect(await run(["status", "T-0001"], status.io)).toBe(0);
    expect(status.text()).toContain("Accepted by you (1):");

    const help = io();
    await run(["help"], help.io);
    expect(help.text()).toContain("accept T-NNNN [<id>...]");
    expect(help.text()).toContain("--reason");
  });
});
