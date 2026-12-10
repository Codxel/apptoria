import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqlitePreviewStore, SqliteRunnerRegistry } from "@apptoria/adapters";
import type { PreviewRow, UrlOpener } from "@apptoria/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { doctorCommand, previewLines } from "../src/doctor.js";
import type { Io } from "../src/io.js";
import { previewCommand } from "../src/preview-command.js";
import { run } from "../src/run.js";

/**
 * Milestone 6 WP8: `apptoria preview` and the preview lines of `task`, `status`, `review`,
 * `approve`, `runner status`, `doctor`, and `config`, in process with the fake engine and the
 * example of `examples/fake-run/preview`. No test opens a browser: `--open` gets a recording opener,
 * and the background runner is a registered row whose serving the test plays.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const EXAMPLE = join(ROOT, "examples", "fake-run", "preview");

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

function makeRepo(dir: string, extra: Record<string, string> = {}): string {
  cpSync(join(EXAMPLE, "app"), dir, { recursive: true });
  for (const [rel, text] of Object.entries(extra)) writeFileSync(join(dir, rel), text);
  git(dir, "init", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  git(dir, "add", "-A");
  git(dir, "commit", "-m", "chore: start");
  return dir;
}

/** An opener that records the URLs instead of starting a browser. */
class RecordingOpener implements UrlOpener {
  readonly urls: string[] = [];
  constructor(private readonly fail = false) {}
  async open(url: string): Promise<{ ok: true } | { ok: false; detail: string }> {
    this.urls.push(url);
    return this.fail ? { ok: false, detail: "no browser here" } : { ok: true };
  }
}

describe("apptoria preview (in process, fake engine)", { timeout: 180_000 }, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;
  let dbPath: string;
  const runnerId = "r-preview-test";

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-preview-cli-"));
    repo = makeRepo(join(base, "preview-app"));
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
      previews: { portRange: [4350, 4359], openWaitMs: 1500 },
    };
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(config)};\n`);
    env = {
      APPTORIA_HOME: join(base, "home"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      // Several tasks of one product with the same script: the milestone 1 to 6 scenarios, no turns.
      APPTORIA_TURNS: "off",
      APPTORIA_FAKE_SCRIPT: join(EXAMPLE, "script-1.json"),
      npm_lifecycle_event: "apptoria",
      COREPACK_ROOT: "/corepack",
    };
    dbPath = join(base, "home", "factory.db");
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  function io(extraEnv: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ...env, ...extraEnv },
      homeDir: base,
      factoryRoot: ROOT,
      isTTY: false,
    };
    return { out, err, io: value, text: () => [...out, ...err].join("\n") };
  }

  async function cli(args: string[], extraEnv: Record<string, string> = {}) {
    const c = io(extraEnv);
    const code = await run(args, c.io);
    return { code, text: c.text() };
  }

  async function withPreviews<T>(fn: (store: SqlitePreviewStore) => Promise<T>): Promise<T> {
    const store = new SqlitePreviewStore({ path: dbPath });
    try {
      return await fn(store);
    } finally {
      await store.close();
    }
  }

  const ref = (taskId: string) => ({ tenantId: "local", taskId });
  const row = (taskId: string, id: string) =>
    withPreviews((s) => s.get(ref(taskId), id)) as Promise<PreviewRow>;

  /** A runner row on another host with a fresh heartbeat: live for the CLI. */
  async function startRunner(): Promise<void> {
    const registry = new SqliteRunnerRegistry({ path: dbPath });
    try {
      await registry.register(
        { runnerId, tenantId: "local", host: "elsewhere", pid: 1, build: "b", slots: 3 },
        () => true,
      );
    } finally {
      await registry.close();
    }
  }

  async function stopRunner(): Promise<void> {
    const registry = new SqliteRunnerRegistry({ path: dbPath });
    try {
      await registry.markStopped(runnerId, "test");
    } finally {
      await registry.close();
    }
  }

  /**
   * Plays the supervisor once `--open` asked for the row (a new `lastOpenedAt`): running on
   * `port`, or the given failure.
   */
  async function serveWhenAsked(
    taskId: string,
    id: string,
    answer: { port: number } | { reason: string; detail: string },
  ): Promise<void> {
    const before = (await row(taskId, id)).lastOpenedAt;
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      const current = await row(taskId, id);
      if (current.desired === "running" && current.lastOpenedAt !== before) {
        await withPreviews((s) =>
          s.update(
            ref(taskId),
            id,
            { status: current.status },
            "port" in answer
              ? {
                  status: "running",
                  runnerId,
                  port: answer.port,
                  url: `http://localhost:${answer.port}`,
                  pid: 4242,
                  startedAt: new Date().toISOString(),
                }
              : {
                  status: "failed",
                  desired: "stopped",
                  reason: answer.reason,
                  detail: answer.detail,
                  runnerId,
                },
          ),
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`${id} was never asked to run`);
  }

  it("lists nothing before any task, and checks the task flags", async () => {
    expect(await cli(["preview"])).toEqual({ code: 0, text: "No previews." });
    for (const args of [
      ["--previews", "weekly"],
      ["--every", "2"],
      ["--previews", "every_n_tasks"],
      ["--previews", "every_n_tasks", "--every", "0"],
      ["--previews", "daily", "--every", "2"],
    ]) {
      const result = await cli(["task", "add orders", "--repo", repo, "--queue", ...args]);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.text).toMatch(/--previews|--every/);
    }
  });

  it("records P1 and P2 while no runner runs, and lists them as waiting", async () => {
    const created = await cli([
      "task",
      "an order list in three steps",
      "--repo",
      repo,
      "--kind",
      "new_project",
      // Milestone 8 item 35: the default is auto now; this suite is about per_milestone.
      "--previews",
      "per_milestone",
      "--foreground",
      "--no-input",
    ]);
    expect(created.text).toContain(
      "Created T-0001: An order list in three steps (new_project, en, project preview-app, budget $25, previews: per_milestone)",
    );
    expect(created.text).toContain("T-0001 is plan_review");
    const approved = await cli(["plan", "T-0001", "--approve", "--foreground"]);
    expect(approved.code, approved.text).toBe(2);
    expect(approved.text).toContain("T-0001 is blocked: CI failed 3 times");
    expect(approved.text).toContain(
      "Preview P1 of T-0001 is recorded but not served: the background runner is not running.",
    );

    const listed = await cli(["preview", "T-0001"]);
    expect(listed.code).toBe(0);
    const lines = listed.text.split("\n");
    expect(lines[0]).toBe("Previews of T-0001 (per_milestone): 2 requested");
    expect(lines[1]).toMatch(
      /^ {2}P1 {2}I1 {2}waiting for the runner {2}[0-9a-f]{7} {2}\d{4}-\d\d-\d\d \d\d:\d\d {2}Order list$/,
    );
    expect(lines[2]).toMatch(/^ {2}P2 {2}I2 {2}waiting for the runner .* {2}Order details$/);
    expect(listed.text).toContain(
      `Note of P2: ${join(base, "home", "runs", "T-0001", "previews", "P2", "what-to-test.md")}`,
    );
    expect(listed.text).toContain("Feedback: 0 waiting, 0 used");
    expect(listed.text).toContain(
      "Previews are served by the background runner, which is not running. Start it: corepack pnpm apptoria runner start",
    );
    const all = await cli(["preview"]);
    expect(all.text).toContain("Previews: 0 running of 3");
    expect(all.text).toContain("T-0001  An order list in three steps");
    expect(all.text).toMatch(/\n {2}P1 {2}I1 {2}waiting for the runner/);
    const json = JSON.parse((await cli(["preview", "T-0001", "--json"])).text) as PreviewRow[];
    expect(json.map((r) => r.previewId)).toEqual(["P1", "P2"]);
  });

  it("refuses --open without a runner, for an unknown id, and with previews off", async () => {
    const opener = new RecordingOpener();
    const c = io();
    expect(await previewCommand(["T-0001", "--open", "P1"], c.io, { opener })).toBe(2);
    expect(c.text()).toBe(
      "Previews are served by the background runner, which is not running. Start it: corepack pnpm apptoria runner start",
    );
    expect(await cli(["preview", "T-0001", "--open", "P9"])).toEqual({
      code: 1,
      text: "T-0001 has no preview P9",
    });
    const off = io({ APPTORIA_PREVIEWS: "off" });
    expect(await previewCommand(["T-0001", "--open", "P1"], off.io, { opener })).toBe(2);
    expect(off.text()).toBe("Previews are off.");
    expect((await cli(["preview", "T-0001", "--open", "P1", "--stop"])).code).toBe(1);
    expect((await cli(["preview", "--now"])).code).toBe(1);
    expect((await cli(["preview", "T-0001", "--no-browser"])).code).toBe(1);
    expect(opener.urls).toEqual([]);
  });

  it("--open asks the runner to start a preview, waits for the row, and opens the URL", async () => {
    await startRunner();
    const opener = new RecordingOpener();
    const c = io();
    const [code] = await Promise.all([
      previewCommand(["T-0001", "--open", "P1"], c.io, { opener, pollMs: 50 }),
      serveWhenAsked("T-0001", "P1", { port: 4350 }),
    ]);
    expect(code, c.text()).toBe(0);
    expect(c.out).toEqual([
      "Starting P1 of T-0001 ...",
      "Opened http://localhost:4350 (P1 of T-0001)",
    ]);
    expect(opener.urls).toEqual(["http://localhost:4350"]);
    expect((await row("T-0001", "P1")).lastOpenedAt).toBeDefined();

    // Running: opened at once; --no-browser prints it; a failed browser command is not a refusal.
    const again = io();
    expect(await previewCommand(["T-0001", "--open", "P1"], again.io, { opener })).toBe(0);
    expect(again.out).toEqual(["Opened http://localhost:4350 (P1 of T-0001)"]);
    const plain = io();
    expect(
      await previewCommand(["T-0001", "--open", "P1", "--no-browser"], plain.io, { opener }),
    ).toBe(0);
    expect(plain.out).toEqual(["P1 of T-0001: http://localhost:4350"]);
    const broken = io();
    expect(
      await previewCommand(["T-0001", "--open", "P1"], broken.io, {
        opener: new RecordingOpener(true),
      }),
    ).toBe(0);
    expect(broken.out).toEqual([
      "Could not open the browser: no browser here",
      "P1 of T-0001: http://localhost:4350. Open it by hand.",
    ]);
    expect(opener.urls).toHaveLength(2);
  });

  it("--open reports a failed start and a start that takes too long", async () => {
    const opener = new RecordingOpener();
    const failed = io();
    const [code] = await Promise.all([
      previewCommand(["T-0001", "--open", "P2"], failed.io, { opener, pollMs: 50 }),
      serveWhenAsked("T-0001", "P2", {
        reason: "not_ready",
        detail: "the app did not answer\nmore",
      }),
    ]);
    expect(code).toBe(2);
    expect(failed.text()).toBe(
      "Starting P2 of T-0001 ...\nP2 of T-0001 did not start (not_ready): the app did not answer",
    );
    const slow = io();
    expect(await previewCommand(["T-0001", "--open", "P2"], slow.io, { opener, pollMs: 50 })).toBe(
      2,
    );
    expect(slow.err).toEqual([
      "P2 of T-0001 is still starting. Check: corepack pnpm apptoria preview T-0001",
    ]);
    expect(opener.urls).toEqual([]);
  });

  it("shows served previews in status, status T-NNNN, and runner status", async () => {
    const status = await cli(["status"]);
    expect(status.text).toMatch(
      /Runner: running \(pid 1, 0 of 3 slots, since .*, previews: 1 of 3\)/,
    );
    expect(status.text).toContain(
      "Previews running (1)\n  T-0001  P1  http://localhost:4350  Run: corepack pnpm apptoria preview T-0001",
    );
    const detail = await cli(["status", "T-0001"]);
    expect(detail.text).toContain(
      "Previews: per_milestone\n  P1  I1  running  http://localhost:4350\n  P2  I2  failed (not_ready): the app did not answer\nFeedback: 0 waiting, 0 used",
    );
    const runner = await cli(["runner", "status"]);
    expect(runner.text).toContain("Previews: 1 running (ports 4350)");
    const listed = await cli(["preview", "T-0001"]);
    expect(listed.text).toContain("Previews of T-0001 (per_milestone): 1 running, 1 failed");
    expect(listed.text).toMatch(
      / {2}P1 {2}I1 {2}running {2}http:\/\/localhost:4350 {2}[0-9a-f]{7}/,
    );
    expect(listed.text).toContain(
      'Open it: corepack pnpm apptoria preview T-0001 --open P1\nComment: corepack pnpm apptoria preview T-0001 --feedback "<text>"',
    );
  });

  it("--stop asks the runner to stop a served preview and stops the others itself", async () => {
    expect((await cli(["preview", "T-0001", "--stop", "P1"])).text).toBe("Stopped P1 of T-0001");
    expect(await row("T-0001", "P1")).toMatchObject({
      status: "running",
      desired: "stopped",
      reason: "operator",
    });
    await stopRunner();
    // The runner is gone: the row that said running is stopped for the factory.
    const listed = await cli(["preview", "T-0001"]);
    expect(listed.text).toContain("P1  I1  stopped (runner not running)");
    expect(listed.text).toContain("restart: corepack pnpm apptoria preview T-0001 --open P1");
    expect((await cli(["preview", "T-0001", "--stop"])).text).toBe("Stopped 2 previews of T-0001");
    expect(await row("T-0001", "P1")).toMatchObject({ status: "stopped", desired: "stopped" });
    expect(await row("T-0001", "P2")).toMatchObject({ status: "failed", desired: "stopped" });
    expect((await cli(["preview", "T-0001", "--stop"])).text).toBe(
      "No preview of T-0001 is running.",
    );
    expect((await cli(["preview", "T-0001", "--stop", "P7"])).code).toBe(1);
  });

  it("--now records a preview of the newest verified commit, or says when it comes", async () => {
    // The newest verified commit of T-0001 already has its preview.
    const sha = (await row("T-0001", "P2")).commitSha;
    const existing = await cli(["preview", "T-0001", "--now"]);
    expect(existing).toEqual({
      code: 0,
      text: `Preview P2 of T-0001 already exists for I2 at ${sha.slice(0, 7)} (failed (not_ready): the app did not answer). Open it: corepack pnpm apptoria preview T-0001 --open P2`,
    });
    // A task with previews off gets one on request.
    const off = await cli([
      "task",
      "an order list in three steps",
      "--repo",
      repo,
      "--kind",
      "new_project",
      "--previews",
      "off",
      "--foreground",
      "--no-input",
    ]);
    expect(off.text).toContain("budget $25, previews: off)");
    expect((await cli(["plan", "T-0002", "--approve", "--foreground"])).code).toBe(2);
    expect((await cli(["preview", "T-0002"])).text).toBe("T-0002 has no previews (mode off).");
    const recorded = await cli(["preview", "T-0002", "--now"]);
    expect(recorded.code, recorded.text).toBe(0);
    const p1 = await row("T-0002", "P1");
    expect(p1).toMatchObject({ trigger: "on_demand", incrementId: "I2", status: "requested" });
    expect(recorded.text).toContain(
      `Preview P1 of T-0002 recorded for I2 at ${p1.commitSha.slice(0, 7)}. It starts in the background: corepack pnpm apptoria preview T-0002`,
    );

    const queued = await cli([
      "task",
      "an order list in three steps",
      "--repo",
      repo,
      "--previews",
      "on_demand",
      "--queue",
    ]);
    expect(queued.text).toContain("Created T-0003: ");
    expect(queued.text).toContain("previews: on_demand)");
    const none = await cli(["preview", "T-0003", "--now"]);
    expect(none.code).toBe(0);
    expect(none.text).toBe(
      "T-0003 has no verified increment yet. The preview is made when I1 is verified.",
    );
    expect((await cli(["preview", "T-0003"])).text).toBe(
      "T-0003 has no previews (mode on_demand).",
    );
    const noPreview = await cli(["preview", "T-0003", "--feedback", "looks good"]);
    expect(noPreview).toEqual({ code: 2, text: "T-0003 has no preview to comment on." });
    expect((await cli(["preview", "T-0003", "--now"], { APPTORIA_PREVIEWS: "off" })).code).toBe(2);
    expect((await cli(["cancel", "T-0003"])).code).toBe(0);
    const finished = await cli(["preview", "T-0003", "--now"]);
    expect(finished).toEqual({ code: 2, text: "T-0003 is cancelled; its previews were removed." });
    expect(await cli(["preview", "T-0003", "--feedback", "late"])).toEqual({
      code: 2,
      text: "T-0003 is cancelled. Create a new task for this change.",
    });
  });

  it("takes the product's default mode from brain/factory.json", async () => {
    const product = makeRepo(join(base, "daily-app"));
    mkdirSync(join(product, "brain"));
    writeFileSync(
      join(product, "brain", "factory.json"),
      `${JSON.stringify({ preview: { mode: "daily" } })}\n`,
    );
    git(product, "add", "-A");
    git(product, "commit", "-m", "chore: previews daily");
    const created = await cli(["task", "add orders", "--repo", product, "--queue"]);
    expect(created.text).toMatch(/Created T-0004: .*, previews: daily\)/);
  });

  it("records feedback with the line for each state, and refuses bad text", async () => {
    const one = await cli([
      "preview",
      "T-0001",
      "--feedback",
      "Orders need a delivery date",
      "--on",
      "P2",
    ]);
    expect(one).toEqual({
      code: 0,
      text: "Feedback P2/F1 on T-0001 recorded.\nIt goes into the analysis when the next increment is verified.",
    });
    expect((await cli(["preview", "T-0001", "--feedback", "   "])).code).toBe(1);
    expect((await cli(["preview", "T-0001", "--feedback", "x".repeat(4001)])).code).toBe(1);
    expect((await cli(["preview", "T-0001", "--feedback", "a", "--feedback-file", "b"])).code).toBe(
      1,
    );
    expect((await cli(["preview", "T-0001", "--on", "P1"])).code).toBe(1);
    const file = join(base, "comment.txt");
    writeFileSync(file, "\uFEFFThe list needs a title\r\n");
    const fromFile = await cli(["preview", "T-0001", "--feedback-file", file]);
    expect(fromFile.text).toContain("Feedback P2/F2 on T-0001 recorded.");
    const listed = await cli(["preview", "T-0001"]);
    expect(listed.text).toContain("Feedback: 2 waiting (P2/F1, P2/F2), 0 used");
  });

  it("feedback after the last increment waits for review, and approve says it was not used", async () => {
    // The second script builds I3, takes the feedback into a new analysis, and adds I4.
    const script2 = { APPTORIA_FAKE_SCRIPT: join(EXAMPLE, "script-2.json") };
    const resumed = await cli(["resume", "T-0001", "--foreground", "--no-input"], script2);
    expect(resumed.text).toContain("T-0001 is plan_review: feedback_changes_scope");
    expect(resumed.text).toContain("Feedback P2/F1, P2/F2 goes into the analysis (round 2)");
    expect((await cli(["preview", "T-0001"])).text).toContain("Feedback: 0 waiting, 2 used");
    const approved = await cli(["plan", "T-0001", "--approve", "--foreground"], script2);
    expect(approved.text).toContain("T-0001 is human_review");

    const late = await cli(
      ["preview", "T-0001", "--feedback", "The total should be bold"],
      script2,
    );
    expect(late.code).toBe(0);
    expect(late.text).toMatch(
      /^Feedback P\d\/F1 on T-0001 recorded\.\nT-0001 is past its last increment\. The feedback stops an automatic merge; see corepack pnpm apptoria review T-0001$/,
    );
    const lateRef = /Feedback (P\d\/F1)/.exec(late.text)?.[1] as string;
    const review = await cli(["review", "T-0001"], script2);
    const pending = join(base, "home", "runs", "T-0001", "previews", "feedback-pending.txt");
    expect(review.text).toContain("Feedback on previews not used yet (1):");
    expect(review.text).toMatch(
      new RegExp(
        `  ${lateRef.replace("/", "\\/")}  \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d  operator: "The total should be bold"`,
      ),
    );
    expect(review.text).toContain(
      `Turn it into changes for the builder: corepack pnpm apptoria reject T-0001 --comments-file "${pending}"`,
    );
    expect(readFileSync(pending, "utf8")).toBe("The total should be bold\n");
    const detail = await cli(["status", "T-0001"]);
    expect(detail.text).toContain(`Feedback: 1 waiting (${lateRef}), 2 used`);

    const merged = await cli(["approve", "T-0001"], script2);
    expect(merged.text).toContain(`Feedback ${lateRef} was not used.`);
    expect(merged.text).toContain("T-0001 is merged into main");
    expect(existsSync(pending)).toBe(true);
  });

  it("prints the previews block of config and the preview lines of doctor", async () => {
    const config = await cli(["config"]);
    expect(config.text).toContain(
      'previews: {"enabled":true,"defaultMode":"auto","maxRunning":3,"portRange":[4350,4359]',
    );
    expect(config.text).toContain("preview note: anthropic/claude-opus-5-5, max $1 per note");
    const off = await cli(["config"], { APPTORIA_PREVIEWS: "off" });
    expect(off.text).toContain("(off in this session: APPTORIA_PREVIEWS)");

    const lines = await previewLines({
      env: { previewsOff: false },
      runnerLive: false,
      rows: [
        { desired: "removed", status: "stopped" } as PreviewRow,
        { desired: "removed", status: "removed" } as PreviewRow,
      ],
      portFree: async (port) => port > 4301,
      portAnswers: async (port) => port === 4305 || port === 4300,
      commandFound: () => false,
      ioEnv: { HTTPS_PROXY: "http://me:secret@proxy.example:8080" },
      prefix: "apptoria",
    });
    expect(lines[0]).toBe(
      "Previews: on, ports 4300-4399 (first free 4302), at most 3 running, served by the background runner on localhost",
    );
    expect(lines.join("\n")).toContain(
      "Previews waiting for cleanup: 1 (removed when the runner starts: apptoria runner start)",
    );
    expect(lines.join("\n")).toContain("Preview ports that answer with no runner: 4300, 4305");
    expect(lines.join("\n")).toContain("Proxy: HTTPS_PROXY holds a user name");
    expect(lines.join("\n")).not.toContain("secret");
    const offLines = await previewLines({
      env: { previewsOff: true },
      runnerLive: true,
      rows: [],
      portFree: async () => true,
      portAnswers: async () => true,
      commandFound: () => true,
      ioEnv: {},
      prefix: "apptoria",
    });
    expect(offLines[0]).toBe("Previews: off in this session (APPTORIA_PREVIEWS)");
    expect(offLines[1]).toMatch(/^Preview browser command: (start|open|xdg-open) \(found\)$/);

    const c = io();
    await doctorCommand([], c.io, {
      engineBinary: () => "/bin/claude",
      git: () => "git version 2.45.0",
      playwrightCore: () => false,
      browser: () => undefined,
      runner: async () => undefined,
      projects: async () => [],
      portFree: async () => true,
      portAnswers: async () => false,
      commandFound: () => true,
    });
    expect(c.text()).toContain(
      "Previews: on, ports 4350-4359 (first free 4350), at most 3 running, served by the background runner on localhost",
    );
  });
});
