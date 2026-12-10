import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentRunRequest,
  ArtifactEntrySchema,
  ReviewBundleSchema,
  ReviewSchema,
  type ScreenshotCapturer,
  ScreenshotRecordSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeHandler, fakeMcpCall, fakeToolCalls } from "../../adapters/src/index.js";
import {
  builderOutput,
  buildStep,
  finding,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  ref,
  reviewerReply,
  simpleHandlers,
  spec,
  startTask,
  stateSequence,
  testConfig,
} from "./helpers.js";

const UI_FILES = { "public/index.html": "<!doctype html>\n<title>Greeting</title>\n" };
const MARKER = "BUILDER-TRANSCRIPT-MARKER";
const REVIEWERS = ["securityReviewer", "uxReviewer", "uiReviewer", "codeReviewer"] as const;

const count = (h: Harness, machine: string) =>
  h.runner.requests.filter((r) => r.machine === machine).length;

function systemText(req: AgentRunRequest): string {
  const sp = req.systemPrompt;
  return sp.kind === "custom" ? sp.text : (sp.append ?? "");
}

function eventsOf(h: Harness, id: string) {
  const text = readFileSync(join(h.env.runsDir, id, "events.jsonl"), "utf8");
  return text
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { type: string; note?: string });
}

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

function capturerOf(result: Awaited<ReturnType<ScreenshotCapturer["capture"]>>) {
  const calls: Parameters<ScreenshotCapturer["capture"]>[0][] = [];
  const capturer: ScreenshotCapturer = {
    capture: async (input) => {
      calls.push(input);
      return result;
    },
  };
  return { capturer, calls };
}

const UI_CONFIG = {
  "brain/factory.json": `${JSON.stringify({
    ui: { start: "node server.mjs", url: "http://localhost:5173" },
  })}\n`,
};

describe("end-to-end reviewing (milestone 2 design 9)", { timeout: 120_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    const [first, ...reopened] = harnesses.splice(0);
    for (const h of reopened) await h.close();
    await first?.dispose();
  });

  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }

  it("runs four clean reviews in round 1 and approves by rule", async () => {
    const h = await harness({ handlers: simpleHandlers(buildStep(passingFiles(1))) });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect((await stateSequence(h, id)).slice(-5)).toEqual([
      "verifying",
      "reviewing",
      "approving",
      "risk",
      "human_review",
    ]);
    const notes = (await h.store.events(h.env.tenantId, id)).map((e) => e.note);
    expect(notes).toContain("4 reviews ready (round 1): 0 blocking, 0 findings");
    const run = (await readJson(h, id, "run.json")) as { reviewRound?: number };
    expect(run.reviewRound).toBe(1);
    const bundle = ReviewBundleSchema.parse(await readJson(h, id, "04-review/round-1/input.json"));
    expect(bundle.files.map((f) => f.path)).toEqual(["src/part1.mjs", "test/part1.test.mjs"]);
    expect(bundle.ci).toHaveLength(1);
    expect(bundle.ci[0]).toMatchObject({ unitId: "I1", attempt: 1, passed: true });
    expect(bundle.changedSinceLastReview).toEqual([]);
    expect(await h.runLog.readText(ref(h, id), "04-review/round-1/diff.patch")).toContain(
      "src/part1.mjs",
    );
    for (const kind of ["security", "code"]) {
      const review = ReviewSchema.parse(
        await readJson(h, id, `04-review/round-1/${kind}/review.json`),
      );
      expect(review).toMatchObject({
        status: "completed",
        decidedBy: "model",
        headSha: bundle.headSha,
      });
      expect(await readJson(h, id, `04-review/round-1/${kind}/meta.json`)).toBeDefined();
      expect(await readJson(h, id, `04-review/round-1/${kind}/input.json`)).toMatchObject({
        reviewer: kind,
        bundle: "04-review/round-1/input.json",
      });
    }
  });

  it("counts blocking findings in the note", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        securityReviewer: () => reviewerReply([finding("security", 1, "critical")]),
        codeReviewer: () => reviewerReply([finding("code", 1, "low"), finding("code", 2, "high")]),
      },
    });
    const { id } = await startTask(h, "Add a greeting helper");
    const notes = (await h.store.events(h.env.tenantId, id)).map((e) => e.note);
    expect(notes).toContain("4 reviews ready (round 1): 2 blocking, 3 findings");
  });

  it("retries only the failed reviewer after an unblock (test 4a)", async () => {
    const fail: FakeHandler = () => ({
      outcome: "error",
      cause: "unknown",
      structuredOutput: undefined,
      errors: ["ui reviewer crashed"],
    });
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep({ ...passingFiles(1), ...UI_FILES })),
        uiReviewer: [fail, fail, () => reviewerReply()],
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("Review step failed: uiReviewer (error, cause unknown)");
    const run = (await readJson(h, id, "run.json")) as { blockedFrom?: string };
    expect(run.blockedFrom).toBe("reviewing");
    for (const kind of ["security", "ux", "code"]) {
      expect(await readJson(h, id, `04-review/round-1/${kind}/review.json`)).toBeDefined();
    }
    expect(await readJson(h, id, "04-review/round-1/ui/review.json")).toBeUndefined();
    const before = Object.fromEntries(REVIEWERS.map((m) => [m, count(h, m)]));
    expect(before).toEqual({ securityReviewer: 1, uxReviewer: 1, uiReviewer: 2, codeReviewer: 1 });

    await h.orchestrator.unblock(h.env.tenantId, id, "Keep it short.");
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("reviewing");
    const after = await h.orchestrator.run(h.env.tenantId, id);
    expect(after.state).toBe("human_review");
    expect(Object.fromEntries(REVIEWERS.map((m) => [m, count(h, m)]))).toEqual({
      ...before,
      uiReviewer: 3,
    });
    // Operator instructions are stored for the builder, never shown to a reviewer.
    const state = (await readJson(h, id, "run.json")) as { operatorInstructions?: string };
    expect(state.operatorInstructions).toBe("Keep it short.");
    const last = h.runner.requests.at(-1) as AgentRunRequest;
    expect(last.prompt).not.toContain("Keep it short.");
  });

  it("reruns only the reviewer whose review was not saved after a crash (test 4b)", async () => {
    let crash = true;
    const h = await harness({
      handlers: simpleHandlers(buildStep(passingFiles(1))),
      wrapRunLog: (inner) => ({
        ...inner,
        writeJson: async (r, path, value, audience) => {
          if (crash && path === "04-review/round-1/code/review.json") {
            crash = false;
            throw new Error("simulated crash");
          }
          return inner.writeJson(r, path, value, audience);
        },
        writeText: (...args) => inner.writeText(...args),
        writeBytes: (...args) => inner.writeBytes(...args),
        readJson: (...args) => inner.readJson(...args),
        readText: (...args) => inner.readText(...args),
        appendLine: (...args) => inner.appendLine(...args),
        list: (...args) => inner.list(...args),
        localDir: (...args) => inner.localDir(...args),
        acquireLock: (...args) => inner.acquireLock(...args),
      }),
    });
    const created = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
    });
    const id = created.task.id;
    await expect(h.orchestrator.run(h.env.tenantId, id)).rejects.toThrow("simulated crash");
    expect(await readJson(h, id, "04-review/round-1/security/review.json")).toBeDefined();
    expect(await readJson(h, id, "04-review/round-1/code/review.json")).toBeUndefined();

    const second = h.reopen();
    harnesses.push(second);
    const record = await second.orchestrator.run(second.env.tenantId, id);
    expect(record.state).toBe("human_review");
    expect(second.runner.requests.map((r) => r.machine)).toEqual([
      "codeReviewer",
      "riskClassifier",
    ]);
  });

  it("gives every reviewer a clean context (test 5)", async () => {
    const checks: {
      machine: string;
      denied: string[];
      tools: string[];
      dirs?: string[];
      text: string;
    }[] = [];
    let runsDir = "";
    const reviewer: FakeHandler = async (req) => {
      const transcript = join(runsDir, req.taskId, "02-build", "I1-a1", "transcript.jsonl");
      const { denied } = await fakeToolCalls(req, [
        { tool: "Read", input: { file_path: transcript } },
        { tool: "Write", input: { file_path: join(req.cwd, "x.txt"), content: "x" } },
        { tool: "Bash", input: { command: "git status" } },
      ]);
      checks.push({
        machine: req.machine,
        denied: denied.map((d) => d.tool),
        tools: req.tools,
        ...(req.additionalDirectories ? { dirs: req.additionalDirectories } : {}),
        text: `${systemText(req)}\n${req.prompt}`,
      });
      return reviewerReply();
    };
    const h = await harness({
      handlers: {
        ...simpleHandlers(
          buildStep(
            { ...passingFiles(1), ...UI_FILES },
            { output: { ...builderOutput, summary: `Done ${MARKER}`, notes: `Notes ${MARKER}` } },
          ),
        ),
        securityReviewer: reviewer,
        uxReviewer: reviewer,
        uiReviewer: reviewer,
        codeReviewer: reviewer,
      },
    });
    runsDir = h.env.runsDir;
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(JSON.stringify(await readJson(h, id, "02-build/I1-a1/build-report.json"))).toContain(
      MARKER,
    );
    expect(checks.map((c) => c.machine).sort()).toEqual([...REVIEWERS].sort());
    for (const check of checks) {
      for (const banned of [MARKER, "transcript.jsonl", "02-build", "build-report"]) {
        expect(check.text, `${check.machine} sees ${banned}`).not.toContain(banned);
      }
      expect(check.tools).toEqual(["Read", "Glob", "Grep"]);
      expect(check.denied).toEqual(["Read", "Write", "Bash"]);
      if (check.machine === "securityReviewer" || check.machine === "codeReviewer") {
        expect(check.dirs).toBeUndefined();
      }
    }
  });

  it("runs reviewers in parallel and splits what is left of the budget (test 6)", async () => {
    let started = 0;
    let release: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const waiting: FakeHandler = async () => {
      started += 1;
      if (started === 2) release();
      await barrier;
      return reviewerReply();
    };
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        securityReviewer: waiting,
        codeReviewer: waiting,
      },
    });
    const { record } = await startTask(h, "Add a greeting helper", { budgetUsd: 1.04 });
    expect(record.state).toBe("human_review");
    const security = h.runner.requests.find((r) => r.machine === "securityReviewer");
    const code = h.runner.requests.find((r) => r.machine === "codeReviewer");
    const s = security?.maxBudgetUsd ?? 0;
    const c = code?.maxBudgetUsd ?? 0;
    expect(s + c).toBeLessThanOrEqual(1 + 1e-9);
    expect(s + c).toBeGreaterThan(0.99);
    expect(s / c).toBeCloseTo(2, 3);
  });

  it("runs reviewers one at a time with maxParallelReviews 1 (test 6, inverted)", async () => {
    let started = 0;
    let release: () => void = () => {};
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const sawBoth: boolean[] = [];
    const waiting: FakeHandler = async () => {
      started += 1;
      if (started === 2) release();
      const both = await Promise.race([
        barrier.then(() => true),
        new Promise<boolean>((resolve) => setTimeout(() => resolve(false), 300)),
      ]);
      sawBoth.push(both);
      return reviewerReply();
    };
    const h = await harness({
      config: testConfig({ maxParallelReviews: 1 }),
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        securityReviewer: waiting,
        codeReviewer: waiting,
      },
    });
    const { record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(sawBoth[0]).toBe(false);
    expect(sawBoth).toHaveLength(2);
  });

  it("skips ux and ui by rule when the change has no UI (test 7)", async () => {
    const h = await harness({ handlers: simpleHandlers(buildStep(passingFiles(1))) });
    const { id } = await startTask(h, "Add a greeting helper");
    expect(count(h, "uxReviewer")).toBe(0);
    expect(count(h, "uiReviewer")).toBe(0);
    for (const kind of ["ux", "ui"]) {
      const review = ReviewSchema.parse(
        await readJson(h, id, `04-review/round-1/${kind}/review.json`),
      );
      expect(review).toMatchObject({
        status: "skipped",
        decidedBy: "rule",
        statusReason: "no UI in this change",
      });
    }
    const bundle = ReviewBundleSchema.parse(await readJson(h, id, "04-review/round-1/input.json"));
    expect(bundle.ui).toMatchObject({ hasUi: false, screenshots: "not_applicable" });
  });

  it("reviews a UI change code-only when screenshots are not configured (test 7)", async () => {
    const h = await harness({
      handlers: simpleHandlers(buildStep({ ...passingFiles(1), ...UI_FILES })),
    });
    const { id } = await startTask(h, "Add a greeting helper");
    const bundle = ReviewBundleSchema.parse(await readJson(h, id, "04-review/round-1/input.json"));
    expect(bundle.ui).toMatchObject({ hasUi: true, screenshots: "skipped" });
    expect(bundle.ui.screenshotsReason).toContain("not_configured");
    const ui = h.runner.requests.find((r) => r.machine === "uiReviewer") as AgentRunRequest;
    expect(ui.prompt).toContain("No screenshots are available (not_configured");
    expect(ui.additionalDirectories).toBeUndefined();
    const review = ReviewSchema.parse(await readJson(h, id, "04-review/round-1/ui/review.json"));
    expect(review.evidence).toBe("diff");
  });

  it("gives the ui and ux reviewers captured screenshots (test 7)", async () => {
    const { capturer, calls } = capturerOf({
      status: "captured",
      shots: [
        { page: "home", viewport: "desktop", url: "http://localhost:5173/", png: PNG },
        { page: "home", viewport: "mobile", url: "http://localhost:5173/", png: PNG },
      ],
      problems: [],
    });
    let shotRead: { allowed: number; denied: number } | undefined;
    const h = await harness({
      repoFiles: UI_CONFIG,
      screenshots: capturer,
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        uiReviewer: async (req) => {
          const dir = req.additionalDirectories?.[0] ?? "";
          const { allowed, denied } = await fakeToolCalls(req, [
            { tool: "Read", input: { file_path: join(dir, "home-desktop.png") } },
          ]);
          shotRead = { allowed: allowed.length, denied: denied.length };
          return reviewerReply();
        },
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      start: "node server.mjs",
      baseUrl: "http://localhost:5173",
      pages: [{ name: "home", path: "/" }],
    });
    const runDir = join(h.env.runsDir, id);
    const shotsDir = join(runDir, "04-review", "round-1", "screenshots");
    expect(readFileSync(join(shotsDir, "home-desktop.png"))).toEqual(Buffer.from(PNG));
    expect(readFileSync(join(shotsDir, "home-mobile.png"))).toEqual(Buffer.from(PNG));
    const record2 = ScreenshotRecordSchema.parse(
      await readJson(h, id, "04-review/round-1/screenshots/capture.json"),
    );
    expect(record2.shots.map((s) => s.file)).toEqual(["home-desktop.png", "home-mobile.png"]);
    const ui = h.runner.requests.find((r) => r.machine === "uiReviewer") as AgentRunRequest;
    expect(ui.additionalDirectories).toEqual([shotsDir]);
    // The path sits inside a JSON block, so Windows backslashes appear escaped.
    expect(ui.prompt).toContain(JSON.stringify(join(shotsDir, "home-desktop.png")));
    expect(shotRead).toEqual({ allowed: 1, denied: 0 });
    const security = h.runner.requests.find((r) => r.machine === "securityReviewer");
    expect(security?.additionalDirectories).toBeUndefined();
    const review = ReviewSchema.parse(await readJson(h, id, "04-review/round-1/ui/review.json"));
    expect(review.evidence).toBe("diff_and_screenshots");
  });

  it("captures the plan's routes and tells the reviewers which pages were not captured (milestone 8 item 1)", async () => {
    const { capturer, calls } = capturerOf({
      status: "captured",
      shots: [
        {
          page: "orders-42",
          viewport: "desktop",
          url: "http://127.0.0.1:5001/orders/42",
          png: PNG,
        },
      ],
      problems: ["orders-42 (mobile) http://127.0.0.1:5001/orders/42: HTTP 500"],
      missed: [
        {
          page: "orders-42",
          viewport: "mobile",
          url: "http://127.0.0.1:5001/orders/42",
          reason: "HTTP 500",
        },
      ],
      baseUrl: "http://127.0.0.1:5001",
      notes: [],
    });
    const planned = spec(1, {
      captures: [{ route: "/orders/42", viewport: "both", note: "The order total" }],
      acceptanceCriteria: [
        {
          id: "AC1",
          text: "Criterion 1 holds",
          checkedBy: "screenshot",
          pointIds: ["P1"],
          route: "/orders/42",
        },
      ],
    });
    const h = await harness({
      repoFiles: UI_CONFIG,
      screenshots: capturer,
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        "supervisor:plan": () => ({ structuredOutput: planned }),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(calls).toHaveLength(1);
    expect(calls[0]?.pages).toEqual([
      { name: "orders-42", path: "/orders/42", viewports: ["desktop", "mobile"] },
    ]);
    const capture = ScreenshotRecordSchema.parse(
      await readJson(h, id, "04-review/round-1/screenshots/capture.json"),
    );
    expect(capture.targets).toEqual(calls[0]?.pages);
    expect(capture.headSha).toMatch(/^[0-9a-f]{40}$/);
    expect(capture.missed).toHaveLength(1);
    expect(capture.baseUrl).toBe("http://127.0.0.1:5001");
    expect(capture.shots.map((s) => s.file)).toEqual(["orders-42-desktop.png"]);
    const ui = h.runner.requests.find((r) => r.machine === "uiReviewer") as AgentRunRequest;
    expect(ui.prompt).toContain("orders-42-desktop.png");
    expect(ui.prompt).toContain("not captured: HTTP 500");
    expect(ui.prompt).toContain("The order total");
  });

  it("records a skipped capture with a notice and reviews code-only (test 7)", async () => {
    const { capturer } = capturerOf({
      status: "skipped",
      code: "no_browser",
      reason: "no Chrome, Edge, or Chromium was found",
    });
    const h = await harness({
      repoFiles: UI_CONFIG,
      screenshots: capturer,
      handlers: simpleHandlers(buildStep(passingFiles(1))),
    });
    const { id } = await startTask(h, "Add a greeting helper");
    expect(eventsOf(h, id).map((e) => e.note)).toContain(
      "UI screenshots skipped: no Chrome, Edge, or Chromium was found",
    );
    const capture = ScreenshotRecordSchema.parse(
      await readJson(h, id, "04-review/round-1/screenshots/capture.json"),
    );
    expect(capture).toMatchObject({ status: "skipped", code: "no_browser" });
    const ui = h.runner.requests.find((r) => r.machine === "uiReviewer") as AgentRunRequest;
    expect(ui.prompt).toContain("No screenshots are available (no_browser");
  });

  it("carries ux and ui forward in round 2 after a fix without UI files (test 7)", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers([
          buildStep({ ...passingFiles(1), ...UI_FILES }),
          buildStep(
            { "src/part1.mjs": "export const part1 = () => 1; // fixed\n" },
            { commit: "fix: parameterize" },
          ),
        ]),
        securityReviewer: [
          () => reviewerReply([finding("security", 1, "critical")]),
          () => reviewerReply(),
        ],
        approver: () => ({
          structuredOutput: {
            decision: "changes_requested",
            changes: [{ findingId: "SEC-1", instruction: "Use a parameterized query." }],
            waived: [],
            reasoning: "SEC-1 is critical.",
          },
        }),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect((await h.store.events(h.env.tenantId, id)).map((e) => e.note)).toContainEqual(
      expect.stringMatching(/^Approved in round 2\./),
    );
    expect(record.note).toMatch(/^Risk medium: /);
    const notes = (await h.store.events(h.env.tenantId, id)).map((e) => e.note);
    expect(notes).toContain("4 reviews ready (round 2): 0 blocking, 0 findings");
    expect(count(h, "uxReviewer")).toBe(1);
    expect(count(h, "uiReviewer")).toBe(1);
    expect(count(h, "securityReviewer")).toBe(2);
    expect(count(h, "codeReviewer")).toBe(2);
    const round2 = ReviewBundleSchema.parse(await readJson(h, id, "04-review/round-2/input.json"));
    expect(round2.changedSinceLastReview).toEqual(["src/part1.mjs"]);
    for (const kind of ["ux", "ui"]) {
      const review = ReviewSchema.parse(
        await readJson(h, id, `04-review/round-2/${kind}/review.json`),
      );
      expect(review).toMatchObject({
        status: "carried_forward",
        carriedFromRound: 1,
        round: 2,
        headSha: round2.headSha,
      });
    }
    // The security reviewer sees its own previous finding.
    const secondSecurity = h.runner.requests.filter((r) => r.machine === "securityReviewer")[1];
    expect(secondSecurity?.prompt).toContain("SEC-1");
  });

  it("gives the brain tools to every machine that reads the brain (test 9)", async () => {
    const searches: Record<string, string> = {};
    const search = async (req: AgentRunRequest, key: string) => {
      const { result, denied } = await fakeMcpCall(req, "brain_search", { query: "security" });
      expect(denied).toBeUndefined();
      searches[key] = result?.text ?? "";
    };
    const base = simpleHandlers(buildStep(passingFiles(1)));
    const h = await harness({
      repoFiles: { "brain/security.md": "# Security\n\n- Product security rule.\n" },
      handlers: {
        ...base,
        "supervisor:analyze": async (req, i) => {
          await search(req, "supervisor");
          return (base["supervisor:analyze"] as FakeHandler)(req, i);
        },
        builder: async (req, i) => {
          await search(req, "builder");
          return (base.builder as FakeHandler)(req, i);
        },
        securityReviewer: async (req) => {
          await search(req, "securityReviewer");
          return reviewerReply();
        },
      },
    });
    const { record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    // The normalizer and the risk classifier read no brain through tools.
    const others = h.runner.requests.filter(
      (r) => r.machine !== "normalizer" && r.machine !== "riskClassifier",
    );
    const classifier = h.runner.requests.find((r) => r.machine === "riskClassifier");
    expect(classifier?.toolServers).toBeUndefined();
    expect(classifier?.tools).toEqual([]);
    expect(new Set(others.map((r) => (r.mode ? `${r.machine}:${r.mode}` : r.machine)))).toEqual(
      new Set([
        "supervisor:analyze",
        "supervisor:plan",
        "builder",
        "securityReviewer",
        "codeReviewer",
      ]),
    );
    for (const req of others) {
      expect(req.toolServers?.[0]?.name, req.machine).toBe("brain");
    }
    const normalizer = h.runner.requests.find((r) => r.machine === "normalizer");
    expect(normalizer?.toolServers).toBeUndefined();
    // Milestone 8 item 27: the supervisor searches both layers; the builder and the reviewers
    // search the project layer only.
    const layers = (text: string) =>
      new Set((JSON.parse(text) as { results: { layer: string }[] }).results.map((r) => r.layer));
    expect(searches.supervisor).toContain("brain/security.md");
    expect(layers(searches.supervisor as string)).toEqual(new Set(["factory", "project"]));
    for (const key of ["builder", "securityReviewer"]) {
      expect(searches[key], key).toContain("brain/security.md");
      expect(layers(searches[key] as string), key).toEqual(new Set(["project"]));
    }
  });

  it("writes every review artifact as internal (test 12)", async () => {
    const h = await harness({ handlers: simpleHandlers(buildStep(passingFiles(1))) });
    const { id } = await startTask(h, "Add a greeting helper");
    const manifest = readFileSync(join(h.env.runsDir, id, "manifest.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => ArtifactEntrySchema.parse(JSON.parse(l)));
    const review = manifest.filter(
      (e) =>
        e.path.startsWith("04-review/") ||
        e.path.startsWith("05-approve/") ||
        e.path === "backlog.jsonl",
    );
    expect(review.length).toBeGreaterThan(0);
    expect(review.every((e) => e.audience === "internal")).toBe(true);
    const client = manifest.filter((e) => e.audience === "client").map((e) => e.path);
    for (const path of client) {
      expect(["00-analysis/plan.md", "00-analysis/round-1/questionnaire.json"]).toContain(path);
    }
  });
});
