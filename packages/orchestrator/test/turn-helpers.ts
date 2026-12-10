import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { type RunEvent, RunEventSchema, type TaskRecord } from "@apptoria/core";
import type { FakeHandler, FakeHandlers, FakeResult } from "../../adapters/src/index.js";
import {
  InProcessTaskRunner,
  localLiveness,
  SqliteRunnerRegistry,
  SystemClock,
} from "../../adapters/src/index.js";
import {
  isRunnable,
  type LoopDeps,
  type LoopState,
  newLoopState,
  runnerSettings,
  runnerTick,
} from "../src/index.js";
import {
  analysis,
  builderOutput,
  cleanReviewers,
  commitAll,
  type Harness,
  normalized,
  point,
  ref,
  spec,
} from "./helpers.js";

/** Milestone 7 test helpers: the product of design section 14 and per-task scripts. */

/** `turnRepo()` without the vendor packages (TO2 adds them in WP5). */
export const TURN_REPO_FILES: Record<string, string> = {
  "src/a.txt": "a\n",
  "src/b.txt": "b\n",
  "docs/guide.md": "# Guide\n",
  "brain/factory.json": `${JSON.stringify({ stack: "web" }, null, 2)}\n`,
};

export const TASK_TEXT = "Add a greeting helper";

/** What one task of a turn test does: its plan's files (or whole plans) and its builder. */
export type TaskScript = {
  files: string[];
  builder: FakeHandler;
  /** Plan replies in order; the last repeats. Default: one increment with `files`. */
  plans?: ((req: Parameters<FakeHandler>[0]) => unknown)[];
  /** Refresh replies at build start (milestone 8 item 12). Default: keep the plan. */
  refresh?: FakeHandler;
};

/** Handlers that dispatch every machine call by task id. */
export function turnHandlers(scripts: Record<string, TaskScript>): FakeHandlers {
  const planCalls = new Map<string, number>();
  const builderCalls = new Map<string, number>();
  const script = (taskId: string): TaskScript => {
    const s = scripts[taskId];
    if (!s) throw new Error(`no script for ${taskId}`);
    return s;
  };
  return {
    ...cleanReviewers(),
    normalizer: () => normalized(),
    "supervisor:analyze": () => ({
      structuredOutput: analysis([
        point("P1", { source: { kind: "user", quote: "greeting helper" } }),
      ]),
    }),
    "supervisor:plan": async (req): Promise<FakeResult> => {
      const s = script(req.taskId);
      const n = planCalls.get(req.taskId) ?? 0;
      planCalls.set(req.taskId, n + 1);
      const plans = s.plans ?? [() => spec(1, { affectedFiles: s.files })];
      const make = plans[Math.min(n, plans.length - 1)] as (typeof plans)[number];
      return { structuredOutput: await make(req) };
    },
    "supervisor:refresh": (req, i) => (script(req.taskId).refresh ?? keepPlanRefresh)(req, i),
    builder: (req) => {
      const n = builderCalls.get(req.taskId) ?? 0;
      builderCalls.set(req.taskId, n + 1);
      return script(req.taskId).builder(req, n);
    },
  };
}

/** The `<plan>` block of a refresh prompt (milestone 8 item 12). */
export function refreshPlanOf(req: Parameters<FakeHandler>[0]): {
  affectedFiles: string[];
  captures: { route: string; viewport: "desktop" | "mobile" | "both"; note?: string }[];
} {
  const match = /<plan>\n([\s\S]*?)\n<\/plan>/.exec(req.prompt);
  if (!match?.[1]) throw new Error("no plan block in the refresh prompt");
  return JSON.parse(match[1]);
}

/** A refresh reply that keeps the plan as it is. */
export const keepPlanRefresh: FakeHandler = (req) => {
  const plan = refreshPlanOf(req);
  return {
    structuredOutput: {
      affectedFiles: plan.affectedFiles,
      captures: plan.captures,
      increments: [],
      criterionRoutes: [],
      reason: "The plan still fits the default branch.",
    },
  };
};

/** A builder step that appends a line to a file (creating it) and commits. */
export function appendLine(
  rel: string,
  line: string,
  extra: Record<string, string> = {},
): FakeHandler {
  return async (req) => {
    const abs = join(req.cwd, ...rel.split("/"));
    const before = existsSync(abs) ? readFileSync(abs, "utf8") : "";
    writeFileSync(abs, `${before}${line}\n`);
    for (const [file, text] of Object.entries(extra)) {
      writeFileSync(join(req.cwd, ...file.split("/")), text);
    }
    commitAll(req, `feat(${req.taskId}): ${line}`);
    return { structuredOutput: builderOutput };
  };
}

/** A promise the test opens by hand. */
export function gate(): { promise: Promise<void>; open(): void } {
  let open = () => {};
  const promise = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { promise, open };
}

/** Polls until `cond` holds; fails with `what` after `timeoutMs`. */
export async function waitFor(
  cond: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 90_000,
): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

export async function stateOf(h: Harness, id: string): Promise<TaskRecord["state"] | undefined> {
  return (await h.store.get(h.env.tenantId, id))?.state;
}

/** Creates a task of the harness product (or another), not run yet. */
export async function create(h: Harness, project = h.project): Promise<string> {
  const { task } = await h.orchestrator.createTask({ text: TASK_TEXT, project });
  return task.id;
}

/** Drives a task in the foreground until it parks, or until it reaches `stopAt`. */
export function drive(h: Harness, id: string, stopAt?: TaskRecord["state"]) {
  return h.orchestrator.run(
    h.env.tenantId,
    id,
    stopAt ? { shouldContinue: (r) => r.state !== stopAt } : {},
  );
}

export async function transitions(h: Harness, id: string): Promise<string[]> {
  return (await h.store.events(h.env.tenantId, id)).map((e) => `${e.from ?? ""}->${e.to}`);
}

/** Every event of `events.jsonl` of a task. */
export async function runEvents(h: Harness, id: string): Promise<RunEvent[]> {
  const text = (await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "";
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .map((l) => RunEventSchema.parse(JSON.parse(l)));
}

export async function turnEvents(h: Harness, id: string): Promise<RunEvent[]> {
  return (await runEvents(h, id)).filter((e) => e.type === "turn");
}

export function claimsOf(h: Harness) {
  if (!h.claims) throw new Error("the harness has no claim store");
  return h.claims;
}

/** Every lease of a task, live or released (read from the database). */
export function leasesOf(
  h: Harness,
  id: string,
): { claimedAt: string; releasedAt: string | null; state: string }[] {
  const db = new DatabaseSync(h.env.dbPath);
  try {
    const rows = db
      .prepare(
        "SELECT claimed_at, released_at, state_at_claim FROM task_leases WHERE tenant_id = ? AND task_id = ? ORDER BY claimed_at",
      )
      .all(h.env.tenantId, id) as {
      claimed_at: string;
      released_at: string | null;
      state_at_claim: string;
    }[];
    return rows.map((r) => ({
      claimedAt: r.claimed_at,
      releasedAt: r.released_at,
      state: r.state_at_claim,
    }));
  } finally {
    db.close();
  }
}

/** The text of a file on a branch of the product, with LF line endings. */
export function fileAt(
  repo: string,
  branch: string,
  path: string,
  gitFn: (cwd: string, ...a: string[]) => string,
) {
  return gitFn(repo, "show", `${branch}:${path}`).replace(/\r\n/g, "\n");
}

/** A runner over the harness that a test ticks by hand (design 5.5), with in-process workers. */
export type TestRunner = {
  deps: LoopDeps;
  state: LoopState;
  logs: string[];
  /** Ticks until `cond` holds. */
  until(cond: () => boolean | Promise<boolean>, what: string, timeoutMs?: number): Promise<void>;
  /** Ticks until no worker runs and nothing can be claimed. */
  drain(timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
};

export async function testRunner(
  h: Harness,
  slots: number,
  extra: Partial<LoopDeps> = {},
): Promise<TestRunner> {
  const registry = new SqliteRunnerRegistry({ path: h.env.dbPath });
  const liveness = localLiveness();
  const runnerId = `r-turns-${slots}`;
  await registry.register(
    {
      runnerId,
      tenantId: h.env.tenantId,
      host: liveness.host,
      pid: process.pid,
      build: "test",
      slots,
    },
    () => true,
  );
  const logs: string[] = [];
  const deps: LoopDeps = {
    tenantId: h.env.tenantId,
    runnerId,
    host: liveness.host,
    queue: h.store,
    store: h.store,
    registry,
    runner: new InProcessTaskRunner({
      queue: h.store,
      run: (tenantId, taskId, options) => h.orchestrator.run(tenantId, taskId, options),
      isRunnable,
    }),
    notifier: h.notifier,
    clock: new SystemClock(),
    orchestrator: h.orchestrator,
    settings: { ...runnerSettings(h.config), slots, pollMs: 10 },
    liveness: (now) => localLiveness(now),
    log: (line) => logs.push(line),
    turns: { tick: () => h.orchestrator.tickTurns(h.env.tenantId) },
    ...extra,
  };
  const state = newLoopState();
  const pause = () => new Promise((resolve) => setTimeout(resolve, 10));
  const runner: TestRunner = {
    deps,
    state,
    logs,
    async until(cond, what, timeoutMs = 120_000) {
      const end = Date.now() + timeoutMs;
      while (!(await cond())) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}\n${logs.join("\n")}`);
        await runnerTick(deps, state);
        await pause();
      }
    },
    async drain(timeoutMs = 120_000) {
      const end = Date.now() + timeoutMs;
      for (;;) {
        const result = await runnerTick(deps, state, { once: true });
        if (result.exit) return;
        if (Date.now() > end) throw new Error(`the runner did not drain\n${logs.join("\n")}`);
        await pause();
      }
    },
    async close() {
      await registry.close();
    },
  };
  return runner;
}

/**
 * `tools/lock.js` of the fixture (design 15.2): writes `package-lock.json` from `package.json`
 * and copies every `file:` dependency into `node_modules`, so a test needs no package manager.
 */
const LOCK_SCRIPT = `import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const deps = pkg.dependencies ?? {};
const packages = { "": { name: pkg.name, dependencies: deps } };
for (const name of Object.keys(deps).sort()) {
  const spec = String(deps[name]);
  if (!spec.startsWith("file:")) throw new Error("only file: dependencies: " + name);
  const from = spec.slice(5).replace(/^\\.\\//, "");
  const to = join("node_modules", name);
  rmSync(to, { recursive: true, force: true });
  mkdirSync("node_modules", { recursive: true });
  cpSync(from, to, { recursive: true });
  packages["node_modules/" + name] = { resolved: from, link: true };
}
const lock = { name: pkg.name, lockfileVersion: 3, requires: true, packages };
writeFileSync("package-lock.json", JSON.stringify(lock, null, 2) + "\\n");
`;

/** The product test of the fixture: every dependency of `package.json` can be imported. */
const DEPS_TEST = `import test from "node:test";
import assert from "node:assert";
import { readFileSync } from "node:fs";
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
for (const name of Object.keys(pkg.dependencies ?? {})) {
  test("imports " + name, async () => {
    const mod = await import(name);
    assert.strictEqual(mod[name](), name);
  });
}
`;

function vendor(name: string): Record<string, string> {
  return {
    [`vendor/${name}/package.json`]: `${JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js" }, null, 2)}\n`,
    [`vendor/${name}/index.js`]: `export const ${name} = () => "${name}";\n`,
  };
}

/** The lockfile `tools/lock.js` writes for the fixture's `package.json` with no dependency. */
const BASE_LOCK = `${JSON.stringify(
  {
    name: "demo-product",
    lockfileVersion: 3,
    requires: true,
    packages: { "": { name: "demo-product", dependencies: {} } },
  },
  null,
  2,
)}\n`;

/** `turnRepo()` of design section 14: the turn files, the vendor packages, and the lock script. */
export const DEPS_REPO_FILES: Record<string, string> = {
  ...TURN_REPO_FILES,
  ".gitignore": "node_modules/\n",
  "package-lock.json": BASE_LOCK,
  "tools/lock.js": LOCK_SCRIPT,
  "test/deps.test.mjs": DEPS_TEST,
  ...vendor("left"),
  ...vendor("right"),
  "brain/factory.json": `${JSON.stringify({ stack: "web", files: { regenerate: "node tools/lock.js" } }, null, 2)}\n`,
};

/** Adds `name` as a `file:` dependency in `dir` and regenerates the lockfile there. */
export function addDependency(dir: string, name: string): void {
  const path = join(dir, "package.json");
  const pkg = JSON.parse(readFileSync(path, "utf8")) as { dependencies?: Record<string, string> };
  pkg.dependencies = { ...(pkg.dependencies ?? {}), [name]: `file:./vendor/${name}` };
  writeFileSync(path, `${JSON.stringify(pkg, null, 2)}\n`);
  execFileSync(process.execPath, ["tools/lock.js"], { cwd: dir, stdio: "pipe" });
}

/** A builder step that adds a dependency, uses it in `file`, and commits. */
export function dependencyBuilder(name: string, file: string): FakeHandler {
  return async (req) => {
    addDependency(req.cwd, name);
    writeFileSync(join(req.cwd, ...file.split("/")), `uses ${name}\n`);
    commitAll(req, `feat(${req.taskId}): add ${name}`);
    return { structuredOutput: builderOutput };
  };
}
