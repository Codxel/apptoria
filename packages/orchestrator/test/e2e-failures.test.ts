import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  ALL_CAPABILITIES,
  BuildReportSchema,
  CiReportSchema,
  ENGINE_PERMISSION_RULE,
  type EngineCatalog,
  EngineConfigError,
  failureHint,
  StepMetaSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  FileBrainReader,
  FsProjectLocks,
  fakeToolCalls,
  LocalCommandRunner,
} from "../../adapters/src/index.js";
import { createOrchestrator, TRIPWIRE_NOTE } from "../src/index.js";
import {
  analysis,
  builderOutput,
  buildStep,
  cleanReviewers,
  failingFiles,
  fixFile,
  git,
  type Harness,
  makeHarness,
  normalized,
  passingFiles,
  point,
  readJson,
  ref,
  ScriptedChannel,
  simpleHandlers,
  spec,
  startTask,
  stateSequence,
} from "./helpers.js";

describe("end-to-end failures", { timeout: 120_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("refuses to start on an engine that lacks a capability a machine requires", async () => {
    h = await makeHarness({ handlers: simpleHandlers([]) });
    const runner = h.runner;
    const noShell: EngineCatalog = {
      run: (request) => runner.run(request),
      describe: (provider) => ({
        provider,
        capabilities: { ...ALL_CAPABILITIES, shell: false },
        validate: () => [],
      }),
      providers: () => ["anthropic"],
    };
    const deps = {
      store: h.store,
      projects: h.projects,
      host: h.host,
      runLog: h.runLog,
      brain: new FileBrainReader(),
      agents: noShell,
      commands: new LocalCommandRunner(),
      channel: h.channel,
      notifier: h.notifier,
      config: h.config,
      env: h.env,
      locks: new FsProjectLocks({ dir: join(h.env.home, "locks") }),
    };
    let error: unknown;
    try {
      createOrchestrator(deps);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(EngineConfigError);
    expect((error as EngineConfigError).problems).toEqual([
      "builder: the anthropic engine lacks shell, which builder requires",
    ]);
    expect((error as Error).message).toContain("builder");
    expect((error as Error).message).toContain("shell");
    expect(runner.requests).toHaveLength(0);
  });

  it("blocks after CI fails 3 times, with three attempt folders", async () => {
    h = await makeHarness({
      handlers: simpleHandlers([
        buildStep(failingFiles(1)),
        buildStep({ "src/a.mjs": "export const a = 1;\n" }),
        buildStep({ "src/b.mjs": "export const b = 1;\n" }),
      ]),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toMatch(/^CI failed 3 times: test: /);
    for (const n of [1, 2, 3]) {
      BuildReportSchema.parse(await readJson(h, id, `02-build/I1-a${n}/build-report.json`));
      const ci = CiReportSchema.parse(await readJson(h, id, `03-verify/I1-a${n}/ci-report.json`));
      expect(ci.passed).toBe(false);
      expect(ci.checks.find((c) => c.name === "test")?.status).toBe("failed");
    }
    expect(await readJson(h, id, "02-build/I1-a4/build-report.json")).toBeUndefined();
    // The retry prompt carries the failing output.
    const retry = h.runner.requests.filter((r) => r.machine === "builder")[1];
    expect(retry?.prompt).toContain("do not weaken or delete tests");
    expect(retry?.prompt).toContain("broken 1");
    expect(h.notifier.notices.some((n) => n.level === "blocked")).toBe(true);
  });

  it("recovers when CI fails once and then passes", async () => {
    h = await makeHarness({
      handlers: simpleHandlers([buildStep(failingFiles(1)), buildStep(fixFile(1))]),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(await stateSequence(h, id)).toEqual([
      "queued",
      "analyzing",
      "plan_ready",
      "building",
      "verifying",
      "building",
      "verifying",
      "reviewing",
      "approving",
      "risk",
      "human_review",
    ]);
    const events = await h.store.events(h.env.tenantId, id);
    expect(events.map((e) => e.note)).toContain("CI failed, attempt 1");
  });

  it("fails the commit check when the builder does not commit", async () => {
    h = await makeHarness({
      handlers: simpleHandlers([
        buildStep(passingFiles(1), { commit: false }),
        async (req) => {
          execFileSync("git", ["add", "-A"], { cwd: req.cwd });
          execFileSync("git", ["commit", "-m", "feat: commit it"], {
            cwd: req.cwd,
            env: { ...process.env, ...req.env },
          });
          return { structuredOutput: builderOutput };
        },
      ]),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    const first = CiReportSchema.parse(await readJson(h, id, "03-verify/I1-a1/ci-report.json"));
    const commit = first.checks.find((c) => c.name === "commit");
    expect(commit?.status).toBe("failed");
    expect(commit?.reason).toContain("No commit since this increment started");
    expect(commit?.reason).toContain("not clean");
    expect(record.state).toBe("human_review");
  });

  it("blocks when a point has no source twice", async () => {
    const unsourced = analysis([point("P1")]);
    delete (unsourced.points[0] as { source?: unknown }).source;
    h = await makeHarness({
      handlers: {
        normalizer: () => normalized(),
        "supervisor:analyze": () => ({ structuredOutput: unsourced }),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("Analysis round 1 failed (invalid_output, cause model_output)");
    expect(record.note).toContain("source");
    expect(h.runner.requests.filter((r) => r.mode === "analyze")).toHaveLength(2);
    const meta = StepMetaSchema.parse(await readJson(h, id, "00-analysis/round-1/meta.json"));
    expect(meta.result).toBe("invalid_output");
  });

  it("stops on a refused tool after one run and probes once after a plain unblock (test 10, analyzing)", async () => {
    const refusedRun = () => ({
      outcome: "invalid_output" as const,
      cause: "tool_refused" as const,
      structuredOutput: undefined,
      errors: ["the result has no structured output"],
      deniedToolCalls: [
        {
          tool: "StructuredOutput",
          ruleId: ENGINE_PERMISSION_RULE,
          reason: "the engine's permission mode refused this tool",
        },
      ],
    });
    h = await makeHarness({
      handlers: { normalizer: () => normalized(), "supervisor:analyze": refusedRun },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    const analyze = () => h?.runner.requests.filter((r) => r.mode === "analyze") ?? [];
    expect(analyze()).toHaveLength(1);
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("Analysis round 1 failed (invalid_output, cause tool_refused)");
    expect(record.note).toContain("Denied tool calls: StructuredOutput x1 (engine_permission).");
    expect(record.note).toContain(failureHint("tool_refused"));
    expect(record.note).not.toContain("Same failure");
    type Run = { lastFailure?: { count: number; cause: string; step: string; costUsd: number } };
    const first = (await readJson(h, id, "run.json")) as Run;
    expect(first.lastFailure).toMatchObject({ count: 1, cause: "tool_refused", step: "analyze" });
    const meta = StepMetaSchema.parse(await readJson(h, id, "00-analysis/round-1/meta.json"));
    expect(meta.cause).toBe("tool_refused");
    expect(meta.denied).toEqual([{ tool: "StructuredOutput", ruleId: ENGINE_PERMISSION_RULE }]);

    await h.orchestrator.unblock(h.env.tenantId, id);
    const second = await h.orchestrator.run(h.env.tenantId, id);
    expect(analyze()).toHaveLength(2);
    expect(second.state).toBe("blocked");
    expect(second.note).toContain("Same failure 2 times ($0.02 spent on it).");
    const after = (await readJson(h, id, "run.json")) as Run;
    expect(after.lastFailure?.count).toBe(2);
    expect(after.lastFailure?.costUsd).toBeCloseTo(0.02);
  });

  it("stops on a refused tool after one run and probes once after a plain unblock (test 10, reviewing)", async () => {
    const refusedRun = () => ({
      outcome: "invalid_output" as const,
      cause: "tool_refused" as const,
      structuredOutput: undefined,
      errors: ["the result has no structured output"],
      deniedToolCalls: [
        {
          tool: "StructuredOutput",
          ruleId: ENGINE_PERMISSION_RULE,
          reason: "the engine's permission mode refused this tool",
        },
      ],
    });
    h = await makeHarness({
      handlers: { ...simpleHandlers(buildStep(passingFiles(1))), securityReviewer: refusedRun },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    const security = () => h?.runner.requests.filter((r) => r.machine === "securityReviewer") ?? [];
    const code = () => h?.runner.requests.filter((r) => r.machine === "codeReviewer") ?? [];
    expect(security()).toHaveLength(1);
    expect(record.state).toBe("blocked");
    expect(record.note).toContain(
      "Review step failed: securityReviewer (invalid_output, cause tool_refused)",
    );
    expect(record.note).toContain("Denied tool calls: StructuredOutput x1 (engine_permission).");
    expect(record.note).toContain(failureHint("tool_refused"));
    expect(record.note).not.toContain("Same failure");
    type Run = {
      blockedFrom?: string;
      lastFailure?: { count: number; cause: string; step: string; machine: string };
    };
    const first = (await readJson(h, id, "run.json")) as Run;
    expect(first.blockedFrom).toBe("reviewing");
    expect(first.lastFailure).toMatchObject({
      count: 1,
      cause: "tool_refused",
      step: "review",
      machine: "securityReviewer",
    });
    const meta = StepMetaSchema.parse(
      await readJson(h, id, "04-review/round-1/security/meta.json"),
    );
    expect(meta.cause).toBe("tool_refused");
    expect(await readJson(h, id, "04-review/round-1/security/review.json")).toBeUndefined();
    expect(await readJson(h, id, "04-review/round-1/code/review.json")).toBeDefined();

    await h.orchestrator.unblock(h.env.tenantId, id);
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("reviewing");
    const second = await h.orchestrator.run(h.env.tenantId, id);
    expect(security()).toHaveLength(2);
    expect(code()).toHaveLength(1);
    expect(second.state).toBe("blocked");
    expect(second.note).toContain("Same failure 2 times ($0.02 spent on it).");
    const after = (await readJson(h, id, "run.json")) as Run;
    expect(after.lastFailure?.count).toBe(2);
  });

  it("retries an unknown error once, then probes once after the unblock and clears lastFailure on success", async () => {
    const boom = () => ({
      outcome: "error" as const,
      cause: "unknown" as const,
      errors: ["boom 42"],
    });
    h = await makeHarness({
      handlers: {
        normalizer: () => normalized(),
        "supervisor:analyze": [
          boom,
          boom,
          boom,
          () => ({
            structuredOutput: analysis([
              point("P1", { source: { kind: "user", quote: "greeting" } }),
            ]),
          }),
        ],
        "supervisor:plan": () => ({ structuredOutput: spec(1) }),
        builder: buildStep(passingFiles(1)),
        ...cleanReviewers(),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    const analyze = () => h?.runner.requests.filter((r) => r.mode === "analyze") ?? [];
    expect(record.state).toBe("blocked");
    expect(analyze()).toHaveLength(2);
    expect(record.note).toContain("(error, cause unknown): boom 42.");

    // Probe: one run, the same failure again.
    await h.orchestrator.unblock(h.env.tenantId, id);
    const second = await h.orchestrator.run(h.env.tenantId, id);
    expect(analyze()).toHaveLength(3);
    expect(second.note).toContain("Same failure 2 times");

    // Probe succeeds: lastFailure is gone and the task moves on.
    await h.orchestrator.unblock(h.env.tenantId, id);
    const third = await h.orchestrator.run(h.env.tenantId, id);
    expect(analyze()).toHaveLength(4);
    expect(third.state).toBe("human_review");
    const run = (await readJson(h, id, "run.json")) as { lastFailure?: unknown };
    expect(run.lastFailure).toBeUndefined();
  });

  it("blocks the build at once on a non-retryable builder failure, without verifying", async () => {
    h = await makeHarness({
      handlers: simpleHandlers(() => ({
        outcome: "error",
        cause: "auth",
        structuredOutput: undefined,
        errors: ["API Error: 401 invalid x-api-key"],
      })),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("I1 attempt 1: the builder step failed (error, cause auth)");
    expect(record.note).toContain(failureHint("auth"));
    expect(h.runner.requests.filter((r) => r.machine === "builder")).toHaveLength(1);
    expect(await readJson(h, id, "03-verify/I1-a1/ci-report.json")).toBeUndefined();
    const run = (await readJson(h, id, "run.json")) as {
      blockedFrom?: string;
      lastFailure?: { step: string; machine: string };
    };
    expect(run.blockedFrom).toBe("building");
    expect(run.lastFailure).toMatchObject({ step: "build", machine: "builder" });
  });

  it("blocks when a client-facing statement leaks twice", async () => {
    h = await makeHarness({
      handlers: {
        normalizer: () => normalized(),
        "supervisor:analyze": () => ({
          structuredOutput: analysis([
            point("P1", { statement: "Per brain/decisions/0004-client-app-stack.md we use Expo." }),
          ]),
        }),
      },
    });
    const { record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("Analysis round 1 failed (validation, cause model_output)");
    expect(record.note).toContain("brain_path");
  });

  it("blocks when the budget runs out in the middle of the build", async () => {
    h = await makeHarness({
      handlers: {
        normalizer: () => normalized(),
        "supervisor:analyze": () => ({
          structuredOutput: analysis([
            point("P1", { source: { kind: "user", quote: "greeting" } }),
          ]),
        }),
        "supervisor:plan": () => ({ structuredOutput: spec(2) }),
        builder: [buildStep(passingFiles(1), { costUsd: 0.5 }), buildStep(passingFiles(2))],
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper", { budgetUsd: 0.53 });
    expect(record.state).toBe("blocked");
    expect(record.note).toBe(
      "Budget exhausted: spent $0.53 of $0.53. Nothing done so far is lost. Run: apptoria resume T-0001 --add-budget 0.50",
    );
    expect(h.runner.requests.filter((r) => r.machine === "builder")).toHaveLength(1);
    const run = (await readJson(h, id, "run.json")) as {
      blockedFrom: string;
      incrementIndex: number;
    };
    expect(run.blockedFrom).toBe("building");
    expect(run.incrementIndex).toBe(1);
  });

  it("denies git push and brain writes through the builder guard", async () => {
    h = await makeHarness({
      handlers: simpleHandlers(async (req) => {
        const { allowed, denied } = await fakeToolCalls(req, [
          { tool: "Bash", input: { command: "git push origin main" } },
          { tool: "Write", input: { file_path: "brain/decisions/0009-x.md", content: "x" } },
          { tool: "Bash", input: { command: "git status" } },
        ]);
        expect(allowed.map((c) => c.tool)).toEqual(["Bash"]);
        expect(denied).toHaveLength(2);
        return buildStep(passingFiles(1))(req, 0);
      }),
    });
    const mainBefore = git(h.repo, "rev-parse", "main");
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    const meta = StepMetaSchema.parse(await readJson(h, id, "02-build/I1-a1/meta.json"));
    expect(meta.deniedToolCalls).toBe(2);
    const events = ((await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; data?: { ruleId?: string } });
    const denied = events.filter((e) => e.type === "hook_denied");
    expect(denied).toHaveLength(2);
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    expect(existsSync(`${h.repo}/brain`)).toBe(false);
  });

  it("blocks through the tripwire when the default branch moves during a build", async () => {
    h = await makeHarness({
      handlers: simpleHandlers(async (req) => {
        await buildStep(passingFiles(1))(req, 0);
        execFileSync("git", ["update-ref", "refs/heads/main", "HEAD"], { cwd: req.cwd });
        return { structuredOutput: builderOutput };
      }),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toBe(TRIPWIRE_NOTE);
    expect(await readJson(h, id, "02-build/I1-a1/build-report.json")).toBeUndefined();
    const events = (await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "";
    expect(events).toContain("tripwire_default_branch");
  });

  it("unblocks with instructions back to building and passes them to the builder", async () => {
    h = await makeHarness({
      handlers: simpleHandlers([
        buildStep(passingFiles(1), {
          output: {
            ...builderOutput,
            status: "needs_clarification",
            scopeQuestions: ["Which locale?"],
          },
        }),
        buildStep(passingFiles(2)),
      ]),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toBe("Builder needs clarification: Which locale?");
    await h.orchestrator.unblock(h.env.tenantId, id, "Use en-US everywhere.");
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("building");
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    const builder = h.runner.requests.filter((r) => r.machine === "builder");
    expect(builder).toHaveLength(2);
    expect(builder[1]?.prompt).toContain("Use en-US everywhere.");
    // The next attempt cycle gets a fresh folder.
    BuildReportSchema.parse(await readJson(h, id, "02-build/I1-a4/build-report.json"));
  });

  it("cancels from plan review and removes the worktree", async () => {
    h = await makeHarness({
      channel: new ScriptedChannel([], [{ kind: "decided", decision: "cancelled" }]),
      handlers: {
        normalizer: () => normalized(),
        "supervisor:analyze": () => ({
          structuredOutput: analysis([
            point("P1", { source: { kind: "user", quote: "greeting" }, areas: ["payments"] }),
          ]),
        }),
        "supervisor:plan": () => ({ structuredOutput: spec(1) }),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("cancelled");
    const run = (await readJson(h, id, "run.json")) as {
      workspace: { path: string; branch: string };
    };
    expect(existsSync(run.workspace.path)).toBe(false);
    expect(git(h.repo, "branch", "--list", run.workspace.branch)).toBe("");
  });
});
