import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isAlive, killTree } from "@apptoria/adapters";
import { afterEach, describe, expect, it } from "vitest";

/**
 * Milestone 7 WP6, TX1 to TX3: the two Done criteria and the skip through the built CLI, as
 * child processes, with the product and scripts of `examples/fake-run/turns` and the fake engine.
 * They need `dist` (built before `pnpm test`), so they are required when CI is set. Every test
 * has its own APPTORIA_HOME and product repo.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = join(ROOT, "packages", "cli", "dist", "main.js");
const built = existsSync(MAIN);
const EXAMPLE = join(ROOT, "examples", "fake-run", "turns");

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
type Fixture = {
  base: string;
  home: string;
  repo: string;
  env: Env;
  scripts: Record<string, string>;
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" });
}

/** The example scripts with the builder's delay set to `delayMs` (or removed). */
function scriptCopy(base: string, name: string, delayMs?: number): string {
  const script = JSON.parse(readFileSync(join(EXAMPLE, name), "utf8")) as {
    builder: Record<string, unknown>[];
  };
  for (const step of script.builder) {
    if (delayMs === undefined || !("delayMs" in step)) delete step.delayMs;
    else step.delayMs = delayMs;
  }
  const path = join(base, name);
  writeFileSync(path, JSON.stringify(script));
  return path;
}

function fixture(guideDelayMs?: number): Fixture {
  const base = mkdtempSync(join(tmpdir(), "apptoria-turns-"));
  const home = join(base, "home");
  const repo = join(base, "turns-app");
  cpSync(join(EXAMPLE, "app"), repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  git(repo, "config", "core.autocrlf", "false");
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "chore: start");
  const scripts = {
    guide: scriptCopy(base, "script-guide.json", guideDelayMs),
    left: scriptCopy(base, "script-left.json"),
    right: scriptCopy(base, "script-right.json"),
  };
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
    APPTORIA_FAKE_SCRIPT: scripts.guide,
    APPTORIA_CONFIG: join(base, "config.mjs"),
  });
  return { base, home, repo, env, scripts };
}

function cli(f: Fixture, args: string[], extraEnv: Env = {}, timeout = 120_000) {
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", MAIN, ...args],
    { cwd: ROOT, env: { ...f.env, ...extraEnv }, encoding: "utf8", timeout, windowsHide: true },
  );
  return {
    status: result.status,
    out: `${result.stdout}${result.stderr}`.replace(/\r\n/g, "\n"),
  };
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
  existsSync(join(f.home, "factory.db"))
    ? query<{ state: string }>(f, "SELECT state FROM tasks WHERE id = ?", id)[0]?.state
    : undefined;

const statesOf = (f: Fixture) =>
  query<{ id: string; state: string; note: string | null }>(
    f,
    "SELECT id, state, note FROM tasks ORDER BY id",
  )
    .map((r) => `${r.id} ${r.state}${r.note ? `: ${r.note}` : ""}`)
    .join("; ");

async function waitFor(what: string, check: () => boolean, f: Fixture, timeoutMs = 90_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${what} (${statesOf(f)})`);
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

const show = (f: Fixture, path: string) =>
  git(f.repo, "show", `main:${path}`).replace(/\r\n/g, "\n");

it.skipIf(!process.env.CI)("has the built CLI in CI, so the turn process tests never skip", () => {
  expect(built).toBe(true);
});

describe.skipIf(!built)("file turns and syncing (child processes)", { timeout: 360_000 }, () => {
  let f: Fixture | undefined;

  afterEach(async () => {
    if (!f) return;
    const current = f;
    f = undefined;
    cli(current, ["runner", "stop", "--now", "--wait", "20"]);
    await Promise.all(factoryPids(current).map((pid) => killTree(pid)));
    const deadline = Date.now() + 20_000;
    while (factoryPids(current).length > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 250));
    }
    rmSync(current.base, { recursive: true, force: true, maxRetries: 3 });
  });

  it("TX1: two tasks on one file through the runner: the second waits without a slot, then both merge with no conflict", async () => {
    f = fixture(4000);
    const fx = f;
    const started = cli(fx, ["runner", "start"]);
    expect(started.status, started.out).toBe(0);
    const first = cli(fx, ["task", "Add a line to the guide", "--repo", fx.repo, "--queue"]);
    expect(first.status, first.out).toBe(0);
    await waitFor("T-0001 to build", () => stateOf(fx, "T-0001") === "building", fx);
    const second = cli(fx, ["task", "Add another line to the guide", "--repo", fx.repo, "--queue"]);
    expect(second.status, second.out).toBe(0);
    await waitFor("T-0002 to wait", () => stateOf(fx, "T-0002") === "awaiting_turn", fx);
    const status = cli(fx, ["status"]);
    expect(status.out).toMatch(/Runner: running \(pid \d+, 1 of 3 slots/);
    expect(status.out).toContain("awaiting_turn (1)");
    expect(status.out).toMatch(
      /Waiting for a turn \(1\)\n {2}T-0002 {2}turns-app {2}behind T-0001 \(building\) for docs\/guide\.md {2}since /,
    );
    const runner = cli(fx, ["runner", "status"]);
    expect(runner.out).toMatch(/Turns: 1 task waits \(turns-app\); details: (\S+ )*apptoria turn/);
    const leases = query<{ task_id: string }>(
      fx,
      "SELECT task_id FROM task_leases WHERE released_at IS NULL",
    ).map((l) => l.task_id);
    expect(leases).toEqual(["T-0001"]);
    await waitFor(
      "both tasks to be done",
      () => stateOf(fx, "T-0001") === "done" && stateOf(fx, "T-0002") === "done",
      fx,
      // Two whole tasks one after the other: 90 s was too short on a loaded Windows runner.
      200_000,
    );
    const subjects = git(fx.repo, "log", "--first-parent", "--format=%s", "main");
    expect(subjects.match(/^Merge: Add a line to the guide$/gm)).toHaveLength(2);
    expect(subjects).not.toMatch(/T-\d{3,}/);
    expect(show(fx, "docs/guide.md")).toMatch(
      /- A line from task 0001\n- A line from task 0002\n$/,
    );
    const parked = query(
      fx,
      "SELECT task_id FROM task_events WHERE to_state IN ('human_review', 'blocked')",
    );
    expect(parked).toEqual([]);
    // The second one never held a lease while it waited.
    const t2 = query<{ state_at_claim: string }>(
      fx,
      "SELECT state_at_claim FROM task_leases WHERE task_id = 'T-0002'",
    ).map((l) => l.state_at_claim);
    expect(t2).not.toContain("awaiting_turn");
    const notices = readFileSync(join(fx.home, "runner", "notices.jsonl"), "utf8");
    expect(notices).toContain("Its turn came: T-0001 merged.");
  });

  it("TX2: two tasks that each add a dependency both land; the second approval syncs and carries", async () => {
    f = fixture();
    const fx = f;
    const left = cli(
      fx,
      ["task", "Add the left package", "--repo", fx.repo, "--foreground", "--no-input"],
      { APPTORIA_FAKE_SCRIPT: fx.scripts.left },
    );
    expect(left.status, left.out).toBe(0);
    expect(left.out).toContain("T-0001 is human_review: Risk medium");
    const right = cli(
      fx,
      ["task", "Add the right package", "--repo", fx.repo, "--foreground", "--no-input"],
      { APPTORIA_FAKE_SCRIPT: fx.scripts.right },
    );
    expect(right.status, right.out).toBe(0);
    expect(right.out).toContain("T-0002 is human_review: Risk medium");
    const rightEnv = { APPTORIA_FAKE_SCRIPT: fx.scripts.right };
    const one = cli(fx, ["approve", "T-0001"], rightEnv);
    expect(one.status, one.out).toBe(0);
    expect(one.out).toContain("T-0001 is merged into main");
    const two = cli(fx, ["approve", "T-0002"], rightEnv);
    expect(two.status, two.out).toBe(0);
    expect(two.out).toContain(
      "The default branch moved since this change was reviewed (2 commits by T-0001).",
    );
    expect(two.out).toContain("Syncing first.");
    expect(two.out).toContain("T-0002 is done");
    const pkg = JSON.parse(show(fx, "package.json")) as { dependencies: Record<string, string> };
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["left", "right"]);
    const lock = show(fx, "package-lock.json");
    expect(lock).toContain('"node_modules/left"');
    expect(lock).toContain('"node_modules/right"');
    // The tests pass at the tip of the default branch.
    execFileSync(process.execPath, ["tools/lock.js"], { cwd: fx.repo, stdio: "pipe" });
    execFileSync(process.execPath, ["--test"], { cwd: fx.repo, stdio: "pipe" });
    const detail = cli(fx, ["status", "T-0002"]);
    expect(detail.out).toContain("shared files combined");
    expect(detail.out).toContain("carried over the sync");
  });

  it("TX3: turn --skip starts a waiting task; the refusals exit 2 and a missing id exits 1", async () => {
    f = fixture();
    const fx = f;
    const first = cli(fx, [
      "task",
      "Add a line to the guide",
      "--repo",
      fx.repo,
      "--foreground",
      "--no-input",
      "--no-auto-merge",
    ]);
    expect(first.out).toContain("T-0001 is human_review");
    const second = cli(fx, ["task", "Add another line", "--repo", fx.repo, "--foreground"]);
    expect(second.status, second.out).toBe(0);
    expect(second.out).toContain("T-0002 is awaiting_turn");
    expect(cli(fx, ["turn", "T-0001", "--skip"]).status).toBe(2);
    expect(cli(fx, ["turn", "--skip"]).status).toBe(1);
    expect(cli(fx, ["turn", "T-0999"]).status).toBe(1);
    const resumed = cli(fx, ["resume", "T-0002"]);
    expect(resumed.status).toBe(2);
    expect(resumed.out).toMatch(/Skip the turn: (\S+ )*apptoria turn T-0002 --skip/);
    const skipped = cli(fx, ["turn", "T-0002", "--skip"]);
    expect(skipped.status, skipped.out).toBe(0);
    expect(skipped.out).toContain("Turn of T-0002 skipped by");
    expect(skipped.out).toContain("T-0002 is done");
    const again = cli(fx, ["turn", "T-0002", "--skip"]);
    expect(again.status).toBe(2);
    expect(again.out.trim()).toBe("T-0002 is done.");
    expect(stateOf(fx, "T-0001")).toBe("human_review");
  });
});
