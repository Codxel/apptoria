import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { FileClaim, SyncRecord, TaskRecord } from "@apptoria/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { turnProductLines, turnSwitchLines } from "../src/doctor.js";
import { nextStepHints } from "../src/hints.js";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";
import { renderStatus } from "../src/status.js";
import {
  buildStartLine,
  expectedFilesLine,
  renderWaitingForTurn,
  syncLine,
  turnText,
  waitersSuffix,
} from "../src/turn-view.js";

/**
 * Milestone 7 WP6: `apptoria turn` and the turn and sync lines of `status`, `status T-NNNN`,
 * `review`, `approve`, `resume`, `cancel`, `doctor`, and `config`, in process with the fake engine
 * and the product and scripts of `examples/fake-run/turns`. No runner: tasks run in the foreground,
 * and a task created with `--no-auto-merge` keeps its files while it waits for the Operator.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A copy of an example script without the builder's delay (the smoke's time to look). */
function scriptCopy(base: string, name: string): string {
  const script = JSON.parse(readFileSync(join(EXAMPLE, name), "utf8")) as {
    builder: Record<string, unknown>[];
  };
  for (const step of script.builder) delete step.delayMs;
  const path = join(base, name);
  writeFileSync(path, JSON.stringify(script));
  return path;
}

describe("apptoria turn (in process, fake engine)", { timeout: 240_000 }, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;
  const scripts: Record<string, string> = {};

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-turn-cli-"));
    repo = join(base, "turns-app");
    cpSync(join(EXAMPLE, "app"), repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    git(repo, "config", "core.autocrlf", "false");
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "chore: start");
    for (const name of ["script-guide.json", "script-left.json", "script-right.json"]) {
      scripts[name] = scriptCopy(base, name);
    }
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
    };
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(config)};\n`);
    env = {
      APPTORIA_HOME: join(base, "home"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      APPTORIA_FAKE_SCRIPT: scripts["script-guide.json"] as string,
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

  async function cli(args: string[], extraEnv: Record<string, string> = {}) {
    const lines: string[] = [];
    const io: Io = {
      out: (l) => lines.push(l),
      err: (l) => lines.push(l),
      env: { ...env, ...extraEnv },
      homeDir: base,
      factoryRoot: ROOT,
      isTTY: false,
    };
    const code = await run(args, io);
    return { code, text: lines.join("\n").replace(/\r\n/g, "\n") };
  }

  const P = "corepack pnpm apptoria";
  const guide = () =>
    execFileSync("git", ["show", "main:docs/guide.md"], { cwd: repo, encoding: "utf8" }).replace(
      /\r\n/g,
      "\n",
    );

  it("shows the line, the waiting task, and its holder; refuses resume and a skip of a task that does not wait", async () => {
    expect(await cli(["turn"])).toEqual({ code: 0, text: "No task waits for a turn." });
    const first = await cli([
      "task",
      "Add a line to the guide",
      "--repo",
      repo,
      "--foreground",
      "--no-input",
      "--no-auto-merge",
    ]);
    expect(first.text).toContain("T-0001 is human_review");
    const second = await cli([
      "task",
      "Add another line to the guide",
      "--repo",
      repo,
      "--foreground",
      "--no-input",
    ]);
    expect(second.code, second.text).toBe(0);
    expect(second.text).toContain("T-0002 is awaiting_turn: Waits for its turn behind T-0001");
    expect(second.text).toContain(`Waits for T-0001. Details: ${P} turn T-0002`);
    expect(second.text).toContain(`Or skip the turn: ${P} turn T-0002 --skip`);

    const status = await cli(["status"]);
    expect(status.text).toContain("awaiting_turn (1)");
    expect(status.text).toMatch(
      /Waiting for you \(1\)\n {2}T-0001 {2}human_review .*\[1 task waits for its files\]/,
    );
    expect(status.text).toMatch(
      /Waiting for a turn \(1\)\n {2}T-0002 {2}turns-app {2}behind T-0001 \(human_review, waits for you\) for docs\/guide\.md {2}since \d{4}-\d\d-\d\d \d\d:\d\d/,
    );

    const line = await cli(["turn"]);
    expect(line.code).toBe(0);
    expect(line.text).toMatch(/^turns-app: 1 waiting, 1 holding files$/m);
    expect(line.text).toMatch(
      /^1 {2}T-0002 {2}waits behind T-0001 \(human_review, waits for you\) for docs\/guide\.md {2}since \d{4}-\d\d-\d\d \d\d:\d\d$/m,
    );
    expect(line.text).toMatch(/^T-0001 {2}human_review {2}holds 1 file {2}1 task waits$/m);

    const waiting = await cli(["turn", "T-0002"]);
    expect(waiting.text).toMatch(
      /^T-0002 waits for its turn: place 1 in line for turns-app, since \d{4}-\d\d-\d\d \d\d:\d\d\.$/m,
    );
    expect(waiting.text).toContain("Behind: T-0001 (human_review): docs/guide.md");
    expect(waiting.text).toContain("Expected files (1):\n  docs/guide.md");
    expect(waiting.text).toContain(`Skip the turn: ${P} turn T-0002 --skip`);

    const holding = await cli(["turn", "T-0001"]);
    expect(holding.text).toMatch(/^T-0001 holds its files since .* \(did not wait\)\.$/m);
    expect(holding.text).toContain("Waiting behind it: T-0002 (docs/guide.md)");

    const json = JSON.parse((await cli(["turn", "T-0002", "--json"])).text) as {
      claim: FileClaim;
      blockers: { taskId: string }[];
    };
    expect(json.claim.status).toBe("waiting");
    expect(json.blockers.map((b) => b.taskId)).toEqual(["T-0001"]);

    const detail = await cli(["status", "T-0002"]);
    expect(detail.text).toContain("Expected files (1): docs/guide.md");
    expect(detail.text).toContain(
      "Turn: waiting, place 1 in line for turns-app, behind T-0001 for docs/guide.md",
    );
    const resumed = await cli(["resume", "T-0002"]);
    expect(resumed).toEqual({
      code: 2,
      text: `T-0002 waits for its turn behind T-0001. Skip the turn: ${P} turn T-0002 --skip`,
    });
    const notWaiting = await cli(["turn", "T-0001", "--skip"]);
    expect(notWaiting).toEqual({
      code: 2,
      text: "T-0001 does not wait for a turn (state human_review).",
    });
    expect((await cli(["turn", "--skip"])).code).toBe(1);
    expect((await cli(["turn", "T-0999"])).code).toBe(1);
    expect((await cli(["turn", "T-0002", "--foreground"])).code).toBe(1);

    const runner = await cli(["runner", "status"]);
    expect(runner.text).toContain(`Turns: 1 task waits (turns-app); details: ${P} turn`);
  });

  it("a cancel of the holder starts the waiting task, which builds from the current default branch", async () => {
    const cancelled = await cli(["cancel", "T-0001"]);
    expect(cancelled.code, cancelled.text).toBe(0);
    expect(cancelled.text).toContain("T-0002 starts: its turn came.");
    // The notices of the orchestrator name the command as `apptoria`.
    expect(cancelled.text).toContain("Continue: apptoria resume T-0002");
    const done = await cli(["resume", "T-0002", "--foreground"]);
    expect(done.code, done.text).toBe(0);
    expect(done.text).toContain("T-0002 is done");
    expect(await cli(["turn", "T-0002"])).toEqual({
      code: 0,
      text: "T-0002 is merged; it holds no files.",
    });
    expect((await cli(["turn", "T-0001"])).text).toBe("T-0001 is cancelled; it holds no files.");
    const detail = await cli(["status", "T-0002"]);
    expect(detail.text).toMatch(
      /Turn: started \d{4}-\d\d-\d\d \d\d:\d\d after (less than a minute|\d+ min) behind T-0001; files released \(merged\)/,
    );
    expect(detail.text).toMatch(
      /Build start: default branch at [0-9a-f]{7}, unchanged since the plan/,
    );
    expect(guide()).toContain("- A line from task 0002\n");
  });

  it("a skipped turn starts at once; the change that merges second is integrated by the builder and reviewed only where it changed", async () => {
    const third = await cli([
      "task",
      "Add a third line to the guide",
      "--repo",
      repo,
      "--foreground",
      "--no-input",
      "--no-auto-merge",
    ]);
    expect(third.text).toContain("T-0003 is human_review");
    const fourth = await cli(["task", "Add a fourth line", "--repo", repo, "--foreground"]);
    expect(fourth.text).toContain("T-0004 is awaiting_turn");
    const skipped = await cli(["turn", "T-0004", "--skip"]);
    expect(skipped.code, skipped.text).toBe(0);
    expect(skipped.text).toContain(
      "Turn of T-0004 skipped by operator. It was behind T-0003 (docs/guide.md). It starts now from the current default branch; a collision is settled when the second of the two merges.",
    );
    expect(skipped.text).toContain("T-0004 is done");
    expect(await cli(["turn", "T-0004", "--skip"])).toEqual({ code: 2, text: "T-0004 is done." });
    expect((await cli(["status", "T-0004"])).text).toMatch(
      /Turn: skipped by operator at \d{4}-\d\d-\d\d \d\d:\d\d; files released \(merged\)/,
    );

    const approved = await cli(["approve", "T-0003"]);
    expect(approved.code, approved.text).toBe(0);
    expect(approved.text).toContain(
      "The default branch moved since this change was reviewed (2 commits by T-0004).",
    );
    expect(approved.text).toContain(
      "Syncing first. It merges under your approval when the tests pass and the risk is not higher; otherwise it comes back to you.",
    );
    expect(approved.text).toContain(`Follow: ${P} status T-0003`);
    // The builder integrated the change, so the approval went back to the Operator.
    expect(approved.text).toContain("T-0003 is human_review");
    const detail = await cli(["status", "T-0003"]);
    expect(detail.text).toContain(
      "Sync 1 (round 2): needs the builder (merge_conflict): docs/guide.md; integrated, reviewed again",
    );
    expect(detail.text).toContain("Syncs: 1 of at most 3");
    expect(detail.text).not.toContain("merges after the sync");
    const review = await cli(["review", "T-0003"]);
    expect(review.text).toContain(
      "Review round 3 covered 1 of 1 files: the ones that changed since round 1",
    );
    const merged = await cli(["approve", "T-0003"]);
    expect(merged.code, merged.text).toBe(0);
    expect(merged.text).toContain("T-0003 is merged into main");
    expect(guide()).toMatch(/- A line from task 0004\n- A line from task 0003\n$/);
  });

  it("two tasks that each add a dependency: the second approval syncs, combines package.json, regenerates the lockfile, and carries the approval", async () => {
    const left = await cli(
      ["task", "Add the left package", "--repo", repo, "--foreground", "--no-input"],
      { APPTORIA_FAKE_SCRIPT: scripts["script-left.json"] as string },
    );
    expect(left.text).toContain("T-0005 is human_review: Risk medium");
    const right = await cli(
      ["task", "Add the right package", "--repo", repo, "--foreground", "--no-input"],
      { APPTORIA_FAKE_SCRIPT: scripts["script-right.json"] as string },
    );
    expect(right.text).toContain("T-0006 is human_review: Risk medium");
    expect(right.text).not.toContain("awaiting_turn");
    const rightEnv = { APPTORIA_FAKE_SCRIPT: scripts["script-right.json"] as string };
    expect((await cli(["approve", "T-0005"], rightEnv)).text).toContain(
      "T-0005 is merged into main",
    );
    const synced = await cli(["approve", "T-0006"], rightEnv);
    expect(synced.code, synced.text).toBe(0);
    expect(synced.text).toContain("Syncing first.");
    expect(synced.text).toContain("T-0006 is done");
    const detail = await cli(["status", "T-0006"]);
    expect(detail.text).toContain("Expected files (1): src/b.txt");
    expect(detail.text).toContain(
      "Sync 1 (round 2): shared files combined (package-lock.json regenerated, package.json: added dependencies: right), tests passed, approval carried",
    );
    expect(detail.text).toMatch(
      /Decision: approved by operator, risk medium at \d{4}-\d\d-\d\d \d\d:\d\d, approved at [0-9a-f]{12} and carried over the sync, merged into main as /,
    );
    const pkg = JSON.parse(git(repo, "show", "main:package.json")) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies).toEqual({ left: "file:./vendor/left", right: "file:./vendor/right" });
    const lock = git(repo, "show", "main:package-lock.json");
    expect(lock).toContain('"node_modules/left"');
    expect(lock).toContain('"node_modules/right"');
  });

  it("doctor and config name the switches and the product's shared files", async () => {
    const doctor = await cli(["doctor"]);
    expect(doctor.text).toContain("Turns: on (");
    expect(doctor.text).toContain("Sync: on (");
    expect(doctor.text).toContain(
      "Shared files (turns-app): package.json, pnpm-lock.yaml, package-lock.json, yarn.lock, PREVIEW.md; stack web",
    );
    const off = await cli(["doctor"], { APPTORIA_TURNS: "off", APPTORIA_SYNC: "0" });
    expect(off.text).toContain("Turns: off in this session (APPTORIA_TURNS)");
    expect(off.text).toContain("Sync: off in this session (APPTORIA_SYNC)");
    const config = await cli(["config"], { APPTORIA_SYNC: "off" });
    expect(config.text).toMatch(/^turns: \{"enabled":true,"maxEntries":200,.*\}$/m);
    expect(config.text).toMatch(
      /^sync: \{"enabled":true,"maxPerTask":3,.*\} \(off in this session: APPTORIA_SYNC\)$/m,
    );
    const help = await cli(["help"]);
    expect(help.text).toContain("turn [T-NNNN]");
    expect(help.text).toContain("APPTORIA_TURNS");
    expect(help.text).toContain("turn: 2 refused (the task does not wait)");
  });
});

describe("turn views (pure)", () => {
  const now = new Date("2026-12-08T10:30:00");
  const claim = (over: Partial<FileClaim>): FileClaim => ({
    tenantId: "local",
    taskId: "T-0043",
    projectId: "shop",
    seq: 3,
    status: "waiting",
    entries: [
      { path: "src/cart.ts", key: "src/cart.ts", kind: "file", source: "plan" },
      { path: "src/api", key: "src/api", kind: "folder", source: "plan" },
    ],
    planVersion: 1,
    queuedAt: "2026-12-08T10:14:00",
    ...over,
  });
  const record = (id: string, state: TaskRecord["state"], note?: string) =>
    ({
      task: { id, projectId: "shop", title: "A task", budgetUsd: 10 },
      state,
      dispatch: "runner",
      ...(note ? { note } : {}),
    }) as unknown as TaskRecord;

  it("renders the status block, the suffix, and the turn texts", () => {
    const waiting = [
      {
        claim: claim({}),
        blockers: [
          {
            taskId: "T-0041",
            seq: 1,
            status: "holding" as const,
            paths: ["src/cart.ts", "src/api/", "a", "b"],
          },
        ],
      },
    ];
    expect(renderWaitingForTurn(waiting, () => "human_review", now)).toEqual([
      "",
      "Waiting for a turn (1)",
      // Milestone 8 item 31: one turn sentence and one time format everywhere.
      "  T-0043  shop  behind T-0041 (human_review, waits for you) for src/cart.ts, src/api/ (+2 more)  since 2026-12-08 10:14",
    ]);
    expect(waitersSuffix("T-0041", waiting)).toBe("  [1 task waits for its files]");
    expect(waitersSuffix("T-0043", waiting)).toBe("");
    const board = renderStatus(
      [
        record("T-0041", "human_review"),
        record("T-0043", "awaiting_turn", "Waits for its turn behind T-0041: src/cart.ts"),
      ],
      new Map(),
      "apptoria",
      { leases: [], now, turns: waiting },
      (r) => nextStepHints(r, "apptoria"),
    );
    expect(board).toContain("awaiting_turn (1)");
    expect(board).toContain("[1 task waits for its files]");
    expect(board).toContain("Waiting for a turn (1)");
    expect(
      nextStepHints(
        record("T-0043", "awaiting_turn", "Waits for its turn behind T-0041: x"),
        "apptoria",
      ),
    ).toEqual([
      "Waits for T-0041. Details: apptoria turn T-0043",
      "Or skip the turn: apptoria turn T-0043 --skip",
    ]);
    const open = [claim({ seq: 2, taskId: "T-0042" }), claim({})];
    expect(
      turnText({ claim: claim({}), open, blockers: waiting[0]?.blockers ?? [], behind: [], now }),
    ).toBe("waiting, place 2 in line for shop, behind T-0041 for src/cart.ts, src/api/ (+2 more)");
    expect(
      turnText({
        claim: claim({
          status: "holding",
          skippedBy: "operator",
          skippedAt: "2026-12-08T10:16:00",
          turnAt: "2026-12-08T10:16:00",
        }),
        open,
        blockers: [],
        behind: ["T-0041"],
        now,
      }),
    ).toBe("skipped by operator at 2026-12-08 10:16");
    expect(
      turnText({
        claim: claim({ status: "holding", turnAt: "2026-12-08T10:20:00" }),
        open,
        blockers: [],
        behind: ["T-0041"],
        now,
      }),
    ).toBe("started 2026-12-08 10:20 after 6 min behind T-0041");
    expect(
      turnText({
        claim: claim({ status: "holding", turnAt: "2026-12-08T10:14:00" }),
        open,
        blockers: [],
        behind: [],
        now,
      }),
    ).toBe("did not wait");
    const many = Array.from({ length: 10 }, (_, i) => ({
      path: `f${i}.ts`,
      kind: "file" as const,
    }));
    expect(expectedFilesLine(many, "apptoria turn T-0043")).toBe(
      "Expected files (10): f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, f5.ts, f6.ts, f7.ts (+2 more): apptoria turn T-0043",
    );
    expect(expectedFilesLine(claim({}).entries, "x")).toBe(
      "Expected files (2): src/cart.ts, src/api/ (folder)",
    );
  });

  it("renders the build start and the sync lines", () => {
    const turn = {
      schemaVersion: 1 as const,
      taskId: "T-0043",
      planVersion: 1,
      waited: true,
      behind: ["T-0041"],
      planBaseSha: "0".repeat(40),
      startBaseSha: `a1b2c3d${"0".repeat(33)}`,
      refreshed: true,
      mergedTasks: ["T-0041"],
      changed: [{ path: "src/cart.ts", status: "modified" as const, additions: 1, deletions: 0 }],
      invalid: [],
      note: { written: true, chars: 100, truncated: false },
      startedAt: "2026-12-08T10:20:00Z",
    };
    expect(buildStartLine(turn)).toBe(
      "Build start: default branch at a1b2c3d, 1 expected file changed since the plan (note: 01-spec/turn-note.md)",
    );
    expect(buildStartLine({ ...turn, invalid: ["src/cart.ts was deleted by T-0041"] })).toBe(
      "Build start: the plan no longer fit (src/cart.ts was deleted by T-0041); planned again",
    );
    const sync: SyncRecord = {
      schemaVersion: 1,
      taskId: "T-0043",
      round: 2,
      n: 1,
      trigger: "risk",
      kind: "shared",
      status: "verified",
      reviewedHeadSha: "r",
      reviewedRound: 1,
      oldBaseSha: "b",
      defaultBranch: "main",
      defaultSha: `a1b2c3d${"0".repeat(33)}`,
      mine: [],
      theirs: [],
      common: ["package.json"],
      shared: [
        {
          path: "package.json",
          rule: "package_json",
          result: "combined",
          detail: "added dependencies: zod",
        },
      ],
      conflicts: [],
      builder: false,
      startedAt: "2026-12-08T10:20:00Z",
    };
    expect(syncLine(sync)).toBe(
      "Sync 1 (round 2): shared files combined (package.json: added dependencies: zod), tests passed, approval carried",
    );
    expect(syncLine({ ...sync, kind: "clean", shared: [], common: [] })).toBe(
      "Sync 1 (round 2): merged main at a1b2c3d, no common file, tests passed, approval carried",
    );
    expect(
      syncLine({
        ...sync,
        kind: "integrate",
        builder: true,
        status: "merged",
        common: ["src/cart.ts"],
        integrateReason: "common_files",
      }),
    ).toBe("Sync 1 (round 2): needs the builder (common_files): src/cart.ts");
  });

  it("doctor lines name the switch and the product's problems", () => {
    expect(
      turnSwitchLines({ turnsOff: false, syncOff: false }, {
        turns: { enabled: false },
      } as never)[0],
    ).toBe("Turns: off (turns.enabled: false in the config); every approved plan builds at once");
    expect(
      turnProductLines(
        {
          products: [
            {
              projectId: "shop",
              shared: ["package.json"],
              missing: ["src/routes.ts"],
              syncOff: true,
            },
          ],
          staleClaims: ["T-0007"],
          mergesInProgress: ["T-0009"],
        },
        "apptoria",
      ),
    ).toEqual([
      "Shared files (shop): package.json; no stack key (the web defaults apply); sync off for this product",
      "Shared files (shop): src/routes.ts is listed in brain/factory.json but does not exist on the default branch",
      "File turns: 1 open claim of finished tasks (T-0007); the runner releases them: apptoria runner start",
      "Sync: T-0009 has a merge in progress in its worktree and no live run; continue it: apptoria resume T-0009",
    ]);
  });
});
