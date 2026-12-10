import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import type { Risk } from "@apptoria/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { renderRisk } from "../src/review-command.js";
import { run } from "../src/run.js";

/**
 * The risk surface of the CLI in process with the fake engine (milestone 4 design section 9 and
 * 13): `review` with its risk block, `approve` printing the level, `task --no-auto-merge`, the
 * status markers, and the hints. Uses the scripts of examples/fake-run/risk.
 */

const script = (name: string) =>
  fileURLToPath(new URL(`../../../examples/fake-run/risk/${name}.json`, import.meta.url));
const COPY = script("copy-change");
const SCHEMA = script("schema-change");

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

function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "demo", private: true, scripts: { test: "node --test" } })}\n`,
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "chore: init");
  return dir;
}

describe("apptoria review, approve, status, and task with risk (fake engine)", {
  timeout: 120_000,
}, () => {
  let base: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-risk-cli-"));
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(CONFIG)};\n`);
    env = {
      APPTORIA_HOME: join(base, "home"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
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

  function io(fakeScript: string) {
    const out: string[] = [];
    const err: string[] = [];
    const stdin = new PassThrough();
    stdin.end("");
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ...env, APPTORIA_FAKE_SCRIPT: fakeScript },
      homeDir: base,
      factoryRoot: base,
      stdin,
      isTTY: false,
    };
    return { out, io: value, text: () => out.join("\n"), errText: () => err.join("\n") };
  }

  it("a copy change merges on its own; review shows low risk, the gate, and the factory's decision", async () => {
    const repo = makeRepo(join(base, "copy-app"));
    const c = io(COPY);
    expect(await run(["task", "change the welcome text", "--repo", repo], c.io)).toBe(0);
    expect(c.text()).toMatch(
      /Merged automatically into main as [0-9a-f]{12} \(risk low\)\. Nothing was pushed/,
    );
    expect(c.text()).toContain("T-0001 is done");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge: Change the welcome text");

    const review = io(COPY);
    expect(await run(["review", "T-0001"], review.io)).toBe(0);
    const text = review.text();
    expect(text).toContain("Risk: low\n  Rules: low\n  Model: low\n");
    expect(text).toContain("  Gate: success");
    expect(text).toMatch(
      /Decision: auto_merged by factory, risk low at \d{4}-\d\d-\d\d \d\d:\d\d, merged into main as /,
    );
    expect(text).not.toContain("Approve and merge");

    const json = io(COPY);
    expect(await run(["review", "T-0001", "--json"], json.io)).toBe(0);
    expect(JSON.parse(json.text())).toMatchObject({
      risk: { final: "low", model: { status: "classified", level: "low" } },
      gate: { conclusion: "success", blockers: [] },
      decision: { decision: "auto_merged", role: "factory", risk: { final: "low" } },
    });

    const status = io(COPY);
    expect(await run(["status", "T-0001"], status.io)).toBe(0);
    expect(status.text()).toContain("Risk: low (rules low, model low)");
    expect(status.text()).toContain("Risk gate: success");
    expect(status.text()).toContain("Decision: auto_merged by factory, risk low");
  });

  it("task --no-auto-merge waits at human_review with the low risk marker; approve at risk classifies by the rules", async () => {
    const repo = makeRepo(join(base, "manual-app"));
    const c = io(COPY);
    expect(
      await run(["task", "change the welcome text", "--repo", repo, "--no-auto-merge"], c.io),
    ).toBe(0);
    expect(c.text()).toContain(
      "project manual-app, budget $5, no automatic merge, previews: auto)",
    );
    expect(c.text()).toContain("Budget: $5.00 (default for chore)");
    expect(c.text()).toContain(
      "T-0002 is human_review: Risk low, not merged automatically: automatic merge is off. Waiting for your review. Branch factory/T-0002-change-the-welcome-text",
    );
    expect(c.text()).toContain(
      `Run: ${PREFIX} review T-0002  (risk low: the change, its reviews, and the verdicts)`,
    );
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("chore: init");

    const status = io(COPY);
    expect(await run(["status"], status.io)).toBe(0);
    expect(status.text()).toContain(
      `  T-0002  human_review  [risk low: automatic merge is off]  Run: ${PREFIX} review T-0002`,
    );
    const review = io(COPY);
    expect(await run(["review", "T-0002"], review.io)).toBe(0);
    expect(review.text()).toContain("  Gate: action_required: automatic merge is off");

    // A milestone 3 task parked at risk: manual, never classified.
    const db = new DatabaseSync(join(env.APPTORIA_HOME as string, "factory.db"));
    try {
      db.prepare("UPDATE tasks SET state = 'risk', dispatch = 'manual' WHERE id = ?").run("T-0002");
    } finally {
      db.close();
    }
    const riskDir = join(env.APPTORIA_HOME as string, "runs", "T-0002", "06-risk");
    for (const file of ["risk.json", "risk-gate.json", "risks.jsonl"]) {
      rmSync(join(riskDir, file), { force: true });
    }
    const parked = io(COPY);
    expect(await run(["status"], parked.io)).toBe(0);
    expect(parked.text()).toContain(`  T-0002  risk  Run: ${PREFIX} review T-0002`);
    const detail = io(COPY);
    expect(await run(["status", "T-0002"], detail.io)).toBe(0);
    expect(detail.text()).toContain(
      `Or: ${PREFIX} resume T-0002 to classify it and let a low-risk change merge on its own`,
    );
    const old = io(COPY);
    expect(await run(["review", "T-0002"], old.io)).toBe(0);
    expect(old.text()).toContain("Risk: not classified yet");

    const approve = io(COPY);
    expect(await run(["approve", "T-0002"], approve.io)).toBe(0);
    expect(approve.out[0]).toBe("Risk: low");
    expect(approve.text()).toMatch(/T-0002 is merged into main \([0-9a-f]{12}\)/);
    expect(existsSync(join(riskDir, "risk.json"))).toBe(true);
    const after = io(COPY);
    expect(await run(["review", "T-0002"], after.io)).toBe(0);
    expect(after.text()).toContain("  Model: not run, decided before classification");
    expect(after.text()).toMatch(/Your decision: approved by operator, risk low at /);
  });

  it("a schema change waits at human_review as high risk with no classifier call; approve prints the level", async () => {
    const repo = makeRepo(join(base, "schema-app"));
    const c = io(SCHEMA);
    expect(await run(["task", "add a notes table", "--repo", repo, "--no-input"], c.io)).toBe(0);
    expect(c.text()).toContain("T-0003 is plan_review: data_model");
    const plan = io(SCHEMA);
    expect(await run(["plan", "T-0003", "--approve"], plan.io)).toBe(0);
    expect(plan.text()).toContain(
      "T-0003 is human_review: Risk high: The change touches migrations or the data schema: migrations/0001_notes.sql. Waiting for your review.",
    );

    const status = io(SCHEMA);
    expect(await run(["status"], status.io)).toBe(0);
    expect(status.text()).toContain(
      `  T-0003  human_review  [risk high]  Run: ${PREFIX} review T-0003`,
    );

    const review = io(SCHEMA);
    expect(await run(["review", "T-0003"], review.io)).toBe(0);
    const text = review.text();
    expect(text).toContain("Risk: high\n  Rules: high\n");
    expect(text).toContain(
      "    H1 The change touches migrations or the data schema: migrations/0001_notes.sql",
    );
    expect(text).toContain("  Model: not run, the rules already say high");
    expect(text).toContain("  Gate: action_required: the change is high risk");
    expect(text).toContain(`Approve and merge into the default branch: ${PREFIX} approve T-0003`);
    expect(
      existsSync(
        join(env.APPTORIA_HOME as string, "runs", "T-0003", "06-risk", "round-1", "meta.json"),
      ),
    ).toBe(false);

    const approve = io(SCHEMA);
    expect(await run(["approve", "T-0003"], approve.io)).toBe(0);
    expect(approve.out[0]).toBe("Risk: high");
    expect(approve.text()).toContain("T-0003 is done");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge: Add a notes table");
  });
});

describe("renderRisk", () => {
  const risk: Risk = {
    schemaVersion: 1,
    taskId: "T-0001",
    round: 1,
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    rulesVersion: 1,
    rules: { level: "low", reasons: [], hits: [] },
    model: {
      status: "failed",
      reasons: ["Risk classifier step failed: cause model_output, after 2 attempts"],
    },
    final: "high",
    stats: { files: 1, additions: 1, deletions: 0, patchTruncated: true },
    classifiedAt: "2026-12-07T00:00:00.000Z",
  };

  it("shows a failed classifier with its step failure, a cut patch, and a check for another head", () => {
    expect(
      renderRisk({
        risk,
        gate: {
          schemaVersion: 1,
          name: "risk-gate",
          taskId: "T-0001",
          tenantId: "local",
          projectId: "demo",
          round: 1,
          headSha: "c".repeat(40),
          baseBranch: "main",
          status: "completed",
          conclusion: "action_required",
          risk: "high",
          blockers: ["classifier_unavailable"],
          title: "t",
          summary: "s",
          completedAt: "2026-12-07T00:00:00.000Z",
        },
      }),
    ).toEqual([
      "Risk: high",
      "  Rules: low",
      "  Model: did not answer (counts as high)",
      "    Risk classifier step failed: cause model_output, after 2 attempts",
      "  The patch sent to the classifier was cut",
      "  Gate: action_required: the automatic risk check could not run (for another head)",
    ]);
  });

  it("says when a task was never classified (milestone 3)", () => {
    expect(renderRisk({ risk: "not_classified" })).toEqual(["Risk: not classified yet"]);
  });
});
