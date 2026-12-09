import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isAlive, killTree } from "@apptoria/adapters";
import { afterEach, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { setup } from "../src/task-command.js";

/**
 * Child-process tests of the runner daemon and the worker (design 13, D2 to D6). They run the
 * built CLI (`pnpm typecheck` builds it before `pnpm test`), so they are required when CI is
 * set, as the engine tests are. Every test uses its own APPTORIA_HOME and the fake engine.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = join(ROOT, "packages", "cli", "dist", "main.js");
const built = existsSync(MAIN);
const EXAMPLE_SCRIPT = join(ROOT, "examples", "fake-run", "script.json");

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

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify({ name: "demo", private: true, type: "module", scripts: { test: "node --test" } })}\n`,
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "chore: init");
  return dir;
}

/**
 * The example script without its question, with a slow builder step. The analysis is listed
 * twice, so a task that asked its question elsewhere (D2) finds its second analysis here.
 */
function writeScript(path: string, builderDelayMs: number): void {
  const script = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8")) as Record<string, unknown[]>;
  const answered = script["supervisor:analyze"]?.[1] as { points: { id: string }[] };
  answered.points = answered.points.filter((p) => p.id !== "P4");
  script["supervisor:analyze"] = [answered, answered];
  const builder = script.builder?.[0] as Record<string, unknown>;
  builder.delayMs = builderDelayMs;
  writeFileSync(path, JSON.stringify(script));
}

type Fixture = { base: string; home: string; env: Env; repos: string[] };

function fixture(builderDelayMs: number): Fixture {
  const base = mkdtempSync(join(tmpdir(), "apptoria-daemon-"));
  const home = join(base, "home");
  writeScript(join(base, "script.json"), builderDelayMs);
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
    // Several tasks of one product with the same script: the milestone 1 to 6 scenarios, no turns.
    APPTORIA_TURNS: "off",
    APPTORIA_FAKE_SCRIPT: join(base, "script.json"),
    APPTORIA_CONFIG: join(base, "config.mjs"),
  });
  return { base, home, env, repos: [makeRepo(join(base, "one")), makeRepo(join(base, "two"))] };
}

function cli(f: Fixture, args: string[], extraEnv: Env = {}, timeout = 60_000) {
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", MAIN, ...args],
    { cwd: ROOT, env: { ...f.env, ...extraEnv }, encoding: "utf8", timeout, windowsHide: true },
  );
  return { status: result.status, out: `${result.stdout}${result.stderr}`, pid: result.pid };
}

/** Creates tasks in this process and hands them to the runner, faster than `task --queue`. */
async function queue(
  f: Fixture,
  repo: string,
  projectId: string,
  count: number,
): Promise<string[]> {
  const io: Io = {
    out: () => {},
    err: () => {},
    env: f.env,
    homeDir: f.base,
    factoryRoot: ROOT,
    isTTY: false,
  };
  const { env, app } = await setup(io, false);
  try {
    const project = await app.projects.upsert({
      tenantId: env.tenantId,
      projectId,
      location: repo,
    });
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const { task } = await app.orchestrator.createTask({
        text: "add a health endpoint",
        project,
      });
      await app.store.enqueue(env.tenantId, task.id);
      ids.push(task.id);
    }
    return ids;
  } finally {
    await app.close();
  }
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

async function waitFor(
  what: string,
  check: () => boolean,
  timeoutMs = 60_000,
  detail?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${what}${detail ? ` (${detail()})` : ""}`);
}

/** Each task's state and note, for a timeout message. */
const statesOf = (f: Fixture) =>
  query<{ id: string; state: string; note: string | null }>(
    f,
    "SELECT id, state, note FROM tasks ORDER BY id",
  )
    .map((r) => `${r.id} ${r.state}${r.note ? `: ${r.note}` : ""}`)
    .join("; ");

/** Every pid the runner and its workers recorded that is still alive. */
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

async function killAll(f: Fixture): Promise<void> {
  // All at once: one by one, a worker can finish its step while the others are being killed.
  await Promise.all(factoryPids(f).map((pid) => killTree(pid)));
  await waitFor("the factory processes to end", () => factoryPids(f).length === 0, 20_000);
}

function peakOverlap(f: Fixture): number {
  const leases = query<{ claimed_at: string; released_at: string | null }>(
    f,
    "SELECT claimed_at, released_at FROM task_leases",
  );
  const edges = leases.flatMap((l) => [
    { at: l.claimed_at, delta: 1 },
    { at: l.released_at ?? "9999", delta: -1 },
  ]);
  edges.sort((a, b) => a.at.localeCompare(b.at) || a.delta - b.delta);
  let open = 0;
  let peak = 0;
  for (const e of edges) {
    open += e.delta;
    peak = Math.max(peak, open);
  }
  return peak;
}

it.skipIf(!process.env.CI)("has the built CLI in CI, so the daemon tests never skip", () => {
  expect(built).toBe(true);
});

describe.skipIf(!built)("runner daemon and worker (child processes)", { timeout: 180_000 }, () => {
  let f: Fixture | undefined;

  afterEach(async () => {
    if (!f) return;
    const current = f;
    f = undefined;
    cli(current, ["runner", "stop", "--now", "--wait", "20"]);
    await killAll(current);
    rmSync(current.base, { recursive: true, force: true, maxRetries: 3 });
  });

  it("D2: queued tasks for two repos run in the background, an answer hands one back, then the runner stops", async () => {
    f = fixture(1500);
    const fx = f;
    const started = cli(fx, ["runner", "start"]);
    expect(started.status, started.out).toBe(0);
    expect(started.out).toMatch(/Runner started \(pid \d+\)/);
    const created = (out: string) => /Created (T-\d{4})/.exec(out)?.[1] as string;
    const ids: string[] = [];
    for (const repo of [fx.repos[0], fx.repos[1]] as string[]) {
      const queued = cli(fx, ["task", "add a health endpoint", "--repo", repo, "--queue"]);
      expect(queued.status, queued.out).toBe(0);
      const id = created(queued.out);
      expect(queued.out).toContain(`${id} is queued for the runner`);
      ids.push(id);
    }
    // The ambiguous task asks its question in this terminal: its script has the question, the
    // runner's does not (one fake script per process).
    const asked = cli(
      fx,
      [
        "task",
        "add a health endpoint",
        "--repo",
        fx.repos[0] as string,
        "--foreground",
        "--no-input",
      ],
      { APPTORIA_FAKE_SCRIPT: EXAMPLE_SCRIPT },
    );
    expect(asked.status, asked.out).toBe(0);
    const ambiguous = created(asked.out);
    expect(asked.out).toContain(`${ambiguous} is awaiting_answers`);
    await waitFor("two tasks at human_review", () =>
      ids.every((id) => stateOf(fx, id) === "human_review"),
    );
    expect(stateOf(fx, ambiguous)).toBe("awaiting_answers");

    const answers = join(fx.base, "answers.json");
    expect(cli(fx, ["answer", ambiguous, "--template", answers]).status).toBe(0);
    const answered = cli(fx, ["answer", ambiguous, "--answers", answers]);
    expect(answered.status, answered.out).toBe(0);
    expect(answered.out).toContain(`${ambiguous} is queued for the runner`);
    ids.push(ambiguous);
    await waitFor("three tasks at human_review", () =>
      ids.every((id) => stateOf(fx, id) === "human_review"),
    );
    const peak = peakOverlap(fx);
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(peak).toBeLessThanOrEqual(3);
    for (const id of ids) {
      expect(existsSync(join(fx.home, "runner", "tasks", `${id}.log`))).toBe(true);
    }
    // The runner sends one notice per settled task, right after the worker exits.
    const notices = () => readFileSync(join(fx.home, "runner", "notices.jsonl"), "utf8");
    await waitFor("the settle notices", () =>
      ids.every((id) => notices().includes(`"message":"${id} is human_review`)),
    );
    const status = cli(fx, ["status"]);
    expect(status.out).toMatch(/Runner: running \(pid \d+, 0 of 3 slots, since /);
    expect(status.out).toContain("Waiting for you (3)");

    const daemon = query<{ pid: number }>(fx, "SELECT pid FROM runners")[0]?.pid as number;
    const stopped = cli(fx, ["runner", "stop"]);
    expect(stopped.status, stopped.out).toBe(0);
    expect(stopped.out).toContain("The runner stopped.");
    await waitFor("the daemon to exit", () => !isAlive(daemon), 20_000);
    expect(query(fx, "SELECT * FROM task_leases WHERE released_at IS NULL")).toEqual([]);
    expect(query(fx, "SELECT * FROM runners WHERE stopped_at IS NULL")).toEqual([]);
    expect(cli(fx, ["runner", "status"]).status).toBe(4);
  });

  it("D3: the starter exits and the daemon lives on", async () => {
    f = fixture(0);
    const fx = f;
    const started = cli(fx, ["runner", "start"]);
    expect(started.status, started.out).toBe(0);
    const status = cli(fx, ["runner", "status"]);
    expect(status.status, status.out).toBe(0);
    const pid = Number(/Runner: running \(pid (\d+)/.exec(status.out)?.[1]);
    expect(pid).toBeGreaterThan(0);
    expect(pid).not.toBe(started.pid);
    expect(isAlive(pid)).toBe(true);
    const again = cli(fx, ["runner", "start"]);
    expect(again.status).toBe(0);
    expect(again.out).toContain(`already running (pid ${pid}`);
    const json = JSON.parse(cli(fx, ["runner", "status", "--json"]).out) as { running: boolean };
    expect(json.running).toBe(true);
  });

  it("D4: after the daemon and its workers are killed mid-step, a new runner finishes the tasks", async () => {
    // Long enough that the kill always lands inside the step, even on a slow Windows runner where
    // spawning and killing processes takes seconds; the restarted step waits it out again.
    f = fixture(20_000);
    const fx = f;
    const started = cli(fx, ["runner", "start"]);
    expect(started.status, started.out).toBe(0);
    const ids = await queue(fx, fx.repos[0] as string, "one", 2);
    await waitFor("both builders running", () => {
      const leases = query<{ task_id: string; pid: number | null }>(
        fx,
        "SELECT task_id, pid FROM task_leases WHERE released_at IS NULL",
      );
      return (
        leases.length === 2 &&
        leases.every((l) => l.pid !== null) &&
        ids.every((id) => stateOf(fx, id) === "building")
      );
    });
    await killAll(fx);
    expect(ids.every((id) => stateOf(fx, id) === "building")).toBe(true);

    const restarted = cli(fx, ["runner", "start"]);
    expect(restarted.status, restarted.out).toBe(0);
    await waitFor(
      "both tasks at human_review",
      () => ids.every((id) => stateOf(fx, id) === "human_review"),
      120_000,
      () => statesOf(fx),
    );
    const repeated = query(
      fx,
      `SELECT task_id, from_state, to_state, COUNT(*) AS n FROM task_events
       GROUP BY task_id, from_state, to_state HAVING n > 1`,
    );
    expect(repeated).toEqual([]);
    // The worker moves the task, then settles its lease (which resets the abandon count).
    await waitFor(
      "the leases to settle",
      () => query(fx, "SELECT * FROM task_leases WHERE released_at IS NULL").length === 0,
    );
    const abandons = query<{ abandon_count: number }>(fx, "SELECT abandon_count FROM tasks");
    expect(abandons.every((r) => r.abandon_count === 0)).toBe(true);
    const outcomes = query<{ outcome: string }>(fx, "SELECT outcome FROM task_leases").map(
      (r) => r.outcome,
    );
    expect(outcomes.filter((o) => o === "expired")).toHaveLength(2);
  });

  it("D5: stop --now during a step, then start: the step runs again and no abandon is counted", async () => {
    f = fixture(4000);
    const fx = f;
    const started = cli(fx, ["runner", "start"]);
    expect(started.status, started.out).toBe(0);
    const [id] = await queue(fx, fx.repos[0] as string, "one", 1);
    await waitFor("the builder running", () => {
      const lease = query<{ pid: number | null }>(
        fx,
        "SELECT pid FROM task_leases WHERE released_at IS NULL",
      )[0];
      return lease?.pid != null && stateOf(fx, id as string) === "building";
    });
    const stopped = cli(fx, ["runner", "stop", "--now"]);
    expect(stopped.status, stopped.out).toBe(0);
    expect(query(fx, "SELECT outcome FROM task_leases")).toEqual([{ outcome: "stopped" }]);
    await waitFor("the workers to end", () => factoryPids(fx).length === 0, 20_000);

    const restarted = cli(fx, ["runner", "start"]);
    expect(restarted.status, restarted.out).toBe(0);
    await waitFor("the task at human_review", () => stateOf(fx, id as string) === "human_review");
    // The worker moves the task first and settles its lease just after.
    await waitFor(
      "the lease to settle",
      () => query(fx, "SELECT 1 FROM task_leases WHERE outcome IS NULL").length === 0,
    );
    const outcomes = query<{ outcome: string }>(
      fx,
      "SELECT outcome FROM task_leases ORDER BY claimed_at",
    ).map((r) => r.outcome);
    expect(outcomes).toEqual(["stopped", "settled"]);
    expect(query(fx, "SELECT abandon_count FROM tasks")).toEqual([{ abandon_count: 0 }]);
    const log = readFileSync(join(fx.home, "runner", "tasks", `${id}.log`), "utf8");
    expect(log.match(/--- \S+ worker for T-0001 at /g)).toHaveLength(2);
    expect(log).toContain("worker for T-0001 at building");
  });

  it("X2: the runner merges a copy change on its own and leaves a schema change at human_review", async () => {
    f = fixture(0);
    const fx = f;
    const smoke = (name: string) => ({
      APPTORIA_FAKE_SCRIPT: join(ROOT, "examples", "risk-smoke", `${name}.json`),
    });
    const [copyRepo, schemaRepo] = fx.repos as [string, string];
    const created = (out: string) => /Created (T-\d{4})/.exec(out)?.[1] as string;
    const mainOf = (repo: string) =>
      execFileSync("git", ["log", "-1", "--format=%s", "main"], {
        cwd: repo,
        encoding: "utf8",
      }).trim();

    // One fake script per process: the runner reads the copy change first, then the schema change.
    expect(cli(fx, ["runner", "start"], smoke("copy-change")).status).toBe(0);
    const copy = cli(
      fx,
      ["task", "change the welcome text", "--repo", copyRepo, "--queue"],
      smoke("copy-change"),
    );
    expect(copy.status, copy.out).toBe(0);
    const copyId = created(copy.out);
    await waitFor(
      "the copy change done",
      () => stateOf(fx, copyId) === "done",
      60_000,
      () => statesOf(fx),
    );
    expect(mainOf(copyRepo)).toBe(`Merge ${copyId}: Change the welcome text`);
    expect(cli(fx, ["runner", "stop"]).status).toBe(0);

    expect(cli(fx, ["runner", "start"], smoke("schema-change")).status).toBe(0);
    const schema = cli(
      fx,
      ["task", "add a notes table", "--repo", schemaRepo, "--queue"],
      smoke("schema-change"),
    );
    expect(schema.status, schema.out).toBe(0);
    const schemaId = created(schema.out);
    await waitFor("the schema plan waiting", () => stateOf(fx, schemaId) === "plan_review");
    // The worker parks the task, then releases its lease; plan --approve needs the lease free.
    await waitFor(
      "the lease to be released",
      () => query(fx, "SELECT 1 FROM task_leases WHERE released_at IS NULL").length === 0,
    );
    const approved = cli(fx, ["plan", schemaId, "--approve"], smoke("schema-change"));
    expect(approved.status, approved.out).toBe(0);
    await waitFor(
      "the schema change at human_review",
      () => stateOf(fx, schemaId) === "human_review",
      60_000,
      () => statesOf(fx),
    );
    expect(mainOf(schemaRepo)).toBe("chore: init");
    const status = cli(fx, ["status"]);
    // The command prefix depends on how the CLI was started (for example "pnpm apptoria" on CI).
    expect(status.out).toMatch(
      new RegExp(
        `  ${schemaId}  human_review  \\[risk high\\]  Run: .*apptoria review ${schemaId}`,
      ),
    );
    expect(status.out).toContain("Waiting for you (1)");
    const notices = readFileSync(join(fx.home, "runner", "notices.jsonl"), "utf8");
    expect(notices).toContain("Merged automatically into main as");
    expect(notices).toContain("Risk high: The change touches migrations or the data schema");
    expect(cli(fx, ["runner", "stop"]).status).toBe(0);
  });

  it("D6: the worker refuses a lease that is not live with exit 12", async () => {
    f = fixture(0);
    const fx = f;
    const [id] = await queue(fx, fx.repos[0] as string, "one", 1);
    const result = cli(fx, ["worker", id as string, "--lease", "0123456789abcdef"]);
    expect(result.status, result.out).toBe(12);
    expect(result.out).toContain("No live lease");
    expect(stateOf(fx, id as string)).toBe("queued");
  });
});
