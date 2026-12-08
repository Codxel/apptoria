import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isAlive, killTree } from "@apptoria/adapters";
import { afterEach, describe, expect, it } from "vitest";

/**
 * The milestone 5 Done criterion through the real CLI (X3) and a lesson learned by the runner
 * daemon (X4), as child processes of the built CLI (`pnpm typecheck` builds it before `pnpm
 * test`). Required when CI is set. Every test has its own APPTORIA_HOME and the fake engine.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = join(ROOT, "packages", "cli", "dist", "main.js");
const built = existsSync(MAIN);
const SMOKE = join(ROOT, "examples", "learning-smoke");
const DECISION = "brain/decisions/0002-notes-are-stored-in-one-json-file.md";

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

type Env = Record<string, string | undefined>;
type Fixture = { base: string; home: string; env: Env };

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function fixture(): Fixture {
  const base = mkdtempSync(join(tmpdir(), "apptoria-learning-"));
  const home = join(base, "home");
  const config = {
    machines: Object.fromEntries(
      MACHINES.map((m) => [
        m,
        { provider: "anthropic", model: "claude-opus-5-5", maxBudgetUsd: 1 },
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
    runner: { pollMs: 200, crashRetrySeconds: 0 },
  };
  writeFileSync(join(base, "config.mjs"), `export default ${JSON.stringify(config)};\n`);
  const env: Env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => !k.startsWith("APPTORIA_") && !k.startsWith("npm_") && !k.endsWith("_API_KEY"),
    ),
  );
  Object.assign(env, {
    APPTORIA_HOME: home,
    APPTORIA_AGENT_RUNNER: "fake",
    APPTORIA_CONFIG: join(base, "config.mjs"),
  });
  return { base, home, env };
}

function cli(f: Fixture, args: string[], script?: string) {
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", MAIN, ...args],
    {
      cwd: ROOT,
      env: { ...f.env, ...(script ? { APPTORIA_FAKE_SCRIPT: script } : {}) },
      encoding: "utf8",
      timeout: 120_000,
      windowsHide: true,
    },
  );
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

/** `apptoria new learn-app` in the data folder, plus a package.json with a test script. */
function newProduct(f: Fixture): string {
  const created = cli(f, ["new", "learn-app"]);
  expect(created.status, created.out).toBe(0);
  const repo = /Created learn-app at (.+)$/m.exec(created.out)?.[1]?.trim() as string;
  expect(git(repo, "log", "--format=%s")).toBe("Start learn-app");
  writeFileSync(
    join(repo, "package.json"),
    `${JSON.stringify({ name: "learn-app", private: true, scripts: { test: "node --test" } })}\n`,
  );
  git(repo, "add", "-A");
  git(
    repo,
    "-c",
    "user.name=Operator",
    "-c",
    "user.email=operator@example.com",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-qm",
    "chore: test script",
  );
  return repo;
}

function query<T>(f: Fixture, sql: string, ...params: string[]): T[] {
  const db = new DatabaseSync(join(f.home, "factory.db"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare(sql).all(...params) as T[];
  } finally {
    db.close();
  }
}

const stateOf = (f: Fixture, id: string) =>
  query<{ state: string }>(f, "SELECT state FROM tasks WHERE id = ?", id)[0]?.state;

async function waitFor(what: string, check: () => boolean, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

function factoryPids(f: Fixture): number[] {
  if (!existsSync(join(f.home, "factory.db"))) return [];
  const runners = query<{ pid: number }>(f, "SELECT pid FROM runners");
  const leases = query<{ pid: number | null }>(
    f,
    "SELECT pid FROM task_leases WHERE pid IS NOT NULL",
  );
  return [...new Set([...runners, ...leases].map((r) => r.pid as number))].filter(
    (pid) => pid !== process.pid && isAlive(pid),
  );
}

it.skipIf(!process.env.CI)("has the built CLI in CI, so the learning tests never skip", () => {
  expect(built).toBe(true);
});

describe.skipIf(!built)("learning through the CLI (child processes)", { timeout: 240_000 }, () => {
  let f: Fixture | undefined;

  afterEach(async () => {
    if (!f) return;
    const current = f;
    f = undefined;
    await Promise.all(factoryPids(current).map((pid) => killTree(pid)));
    try {
      rmSync(current.base, { recursive: true, force: true, maxRetries: 5 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  it("X3: a decision settled in task 1 is approved and respected by task 2 without a question", () => {
    f = fixture();
    const fx = f;
    const repo = newProduct(fx);
    const task1 = join(SMOKE, "task-1.json");
    const task2 = join(SMOKE, "task-2.json");

    const created = cli(
      fx,
      ["task", "add notes to the app", "--repo", repo, "--foreground", "--no-input"],
      task1,
    );
    expect(created.status, created.out).toBe(0);
    expect(created.out).toContain("T-0001 is awaiting_answers: 1 question");
    const answers = join(fx.base, "answers.json");
    expect(cli(fx, ["answer", "T-0001", "--template", answers], task1).status).toBe(0);
    const answered = cli(fx, ["answer", "T-0001", "--answers", answers, "--foreground"], task1);
    expect(answered.status, answered.out).toBe(0);
    expect(answered.out).toContain(
      "T-0001 is done: Merged; 1 decision waits for your approval: apptoria brain show T-0001",
    );
    // The command prefix depends on how the CLI was started (for example "pnpm apptoria" on CI).
    expect(answered.out).toMatch(/Run: .*apptoria brain show T-0001 {2}\(the brain entries/);
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe(
      "Merge T-0001: Add notes to the app",
    );

    const status = cli(fx, ["status"]);
    expect(status.out).toContain("Brain entries waiting for you (1)");
    const show = cli(fx, ["brain", "show", "T-0001"]);
    expect(show.status, show.out).toBe(0);
    expect(show.out).toContain(`File ${DECISION} (would be written):`);
    expect(show.out).toContain(
      'Question: "Where should notes be stored?" Answer (operator): "In one JSON file"',
    );

    const approved = cli(fx, ["brain", "approve", "T-0001"], task1);
    expect(approved.status, approved.out).toBe(0);
    expect(approved.out).toContain(`  E1  ${DECISION}`);
    expect(approved.out).toContain("Nothing was pushed.");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge project notes from T-0001");
    // The committed blob, so line endings are as committed on every platform.
    const file = git(repo, "show", `main:${DECISION}`);
    expect(file).toContain("# 0002. Notes are stored in one JSON file");
    expect(file).toContain("- Status: accepted");

    const second = cli(
      fx,
      ["task", "let me delete a note", "--repo", repo, "--foreground", "--no-input"],
      task2,
    );
    expect(second.status, second.out).toBe(0);
    expect(second.out).toContain("T-0002 is done: Merged; nothing to record");
    expect(second.out).not.toContain("awaiting_answers");
    const analysis = join(fx.home, "runs", "T-0002", "00-analysis");
    expect(existsSync(join(analysis, "round-1", "analysis.json"))).toBe(true);
    expect(existsSync(join(analysis, "round-1", "questionnaire.json"))).toBe(false);
    expect(existsSync(join(analysis, "round-2"))).toBe(false);
    expect(readFileSync(join(analysis, "plan.internal.md"), "utf8")).toContain(
      `Resolved with the brain: project: ${DECISION}`,
    );
    const plan = cli(fx, ["plan", "T-0002", "--show"], task2);
    expect(plan.out).toContain(`Resolved with the brain: project: ${DECISION}`);
  });

  it("X4: the runner learns a lesson from refused commands and merges it on its own", async () => {
    f = fixture();
    const fx = f;
    const repo = newProduct(fx);
    // The lesson script of the smoke, for the first task of this data folder.
    const script = JSON.parse(readFileSync(join(SMOKE, "task-3.json"), "utf8"));
    script.brainWriter[0].entries[0].evidence = [{ kind: "failure", ref: "T-0001#1" }];
    const scriptPath = join(fx.base, "lesson.json");
    writeFileSync(scriptPath, JSON.stringify(script));

    const started = cli(fx, ["runner", "start"], scriptPath);
    expect(started.status, started.out).toBe(0);
    const queued = cli(
      fx,
      ["task", "change the welcome text", "--repo", repo, "--queue"],
      scriptPath,
    );
    expect(queued.status, queued.out).toBe(0);
    await waitFor("the task done", () => stateOf(fx, "T-0001") === "done");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge project notes from T-0001");
    const lessons = git(repo, "ls-tree", "--name-only", "main", "brain/lessons/");
    expect(lessons).toMatch(
      /^brain\/lessons\/\d{4}-\d{2}-\d{2}-T-0001-do-not-push-from-a-task\.md$/,
    );
    const notices = readFileSync(join(fx.home, "runner", "notices.jsonl"), "utf8");
    expect(notices).toContain("Done: merged. Merged; recorded 1 lesson");
    const list = cli(fx, ["brain", "list", "learn-app", "--all"]);
    expect(list.out).toContain("E1  lesson  project  applied  Do not push from a task");
    expect(cli(fx, ["runner", "stop"]).status).toBe(0);
  });
});
