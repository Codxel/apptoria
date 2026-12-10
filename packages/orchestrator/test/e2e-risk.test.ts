import { existsSync } from "node:fs";
import {
  MergeDecisionSchema,
  type RiskGateCheck,
  RiskGateCheckSchema,
  RiskSchema,
  RunStateSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandlers } from "../../adapters/src/index.js";
import {
  autoMergeConfig,
  buildStep,
  COPY_CHANGE_FILES,
  expectOnlyLowAutoMerges,
  fixBuilder,
  git,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  ref,
  riskReply,
  SCHEMA_CHANGE_FILES,
  simpleHandlers,
  startTask,
  stateSequence,
  testConfig,
} from "./helpers.js";

const OPERATOR = "operator";

async function riskOf(h: Harness, id: string) {
  return RiskSchema.parse(await readJson(h, id, "06-risk/risk.json"));
}

async function gateOf(h: Harness, id: string): Promise<RiskGateCheck> {
  return RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json"));
}

function classifierCalls(h: Harness): number {
  return h.runner.requests.filter((r) => r.machine === "riskClassifier").length;
}

describe("risk classification and the human path (milestone 4 WP5a)", { timeout: 180_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) {
      // O16: whatever a test did, no automatic merge of anything but low risk was recorded.
      await expectOnlyLowAutoMerges(h);
      await h.dispose();
    }
  });
  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }

  it("O3: a schema change waits at human_review with risk high; approve merges it", async () => {
    const h = await harness({
      config: autoMergeConfig(),
      handlers: simpleHandlers(buildStep(SCHEMA_CHANGE_FILES)),
    });
    const mainBefore = git(h.repo, "rev-parse", "main");
    const { id, record } = await startTask(h, "Add a notes table");
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(
      /^Risk high: The change touches migrations or the data schema: migrations\/0001_notes\.sql\. Waiting for your review\. Branch factory\//,
    );
    expect((await stateSequence(h, id)).slice(-3)).toEqual(["approving", "risk", "human_review"]);
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    // The rules said high, so the classifier was not called and cost nothing.
    expect(classifierCalls(h)).toBe(0);
    expect(await readJson(h, id, "06-risk/round-1/meta.json")).toBeUndefined();
    const risk = await riskOf(h, id);
    expect(risk).toMatchObject({
      round: 1,
      final: "high",
      rules: { level: "high" },
      model: { status: "skipped_rules_high" },
      stats: { files: 2, patchTruncated: false },
    });
    expect(risk.rules.hits.map((hit) => hit.rule)).toContain("H1");
    expect(await readJson(h, id, "06-risk/round-1/input.json")).toMatchObject({
      round: 1,
      headSha: risk.headSha,
      criticalGlobs: [],
    });
    expect(await gateOf(h, id)).toMatchObject({
      conclusion: "action_required",
      risk: "high",
      blockers: ["risk_high"],
      title: "Risk: high. Waiting for approval.",
    });
    expect(h.notifier.notices.at(-1)).toMatchObject({ level: "info", message: record.note });

    const approved = await h.orchestrator.approveChange(h.env.tenantId, id, {
      decidedBy: OPERATOR,
    });
    expect(approved.status).toBe("merged");
    expect(MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"))).toMatchObject(
      {
        decision: "approved",
        role: "operator",
        decidedBy: OPERATOR,
        risk: {
          final: "high",
          rules: "high",
          model: null,
          modelStatus: "skipped_rules_high",
          gate: "action_required",
        },
      },
    );
    expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("done");
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe("Merge: Add a greeting helper");
  });

  it("O4: the model raises the level, never lowers it", async () => {
    // Rules low (a copy change), model high: high.
    const raise = await harness({
      config: autoMergeConfig(),
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        riskClassifier: () => riskReply("high", ["Welcome.tsx changes who can see the page."]),
      },
    });
    const first = await startTask(raise, "Change the welcome text");
    expect(first.record.state).toBe("human_review");
    expect(first.record.note).toMatch(
      /^Risk high: Welcome\.tsx changes who can see the page\. Waiting for your review/,
    );
    expect(await riskOf(raise, first.id)).toMatchObject({
      rules: { level: "low", hits: [] },
      model: { status: "classified", level: "high" },
      final: "high",
    });
    expect((await gateOf(raise, first.id)).blockers).toEqual(["risk_high"]);
    // The classifier saw the diff and not the rules' result.
    const call = raise.runner.requests.find((r) => r.machine === "riskClassifier");
    expect(call?.prompt).toContain("Welcome back");
    expect(call?.tools).toEqual([]);

    // Rules medium (a backend file), model low: medium.
    const keep = await harness({
      config: autoMergeConfig(),
      handlers: simpleHandlers(buildStep(passingFiles(1))),
    });
    const second = await startTask(keep, "Add a greeting helper");
    expect(second.record.state).toBe("human_review");
    expect(await riskOf(keep, second.id)).toMatchObject({
      rules: { level: "medium" },
      model: { status: "classified", level: "low" },
      final: "medium",
    });
    expect((await gateOf(keep, second.id)).blockers).toEqual(["risk_medium"]);
    expect(git(keep.repo, "log", "-1", "--format=%s", "main")).toBe("chore: init");
  });

  const unavailable: [string, FakeHandlers[string], string, number][] = [
    [
      "a tool refusal",
      () => ({ outcome: "error", cause: "tool_refused", errors: ["the guard refused a tool"] }),
      "tool_refused",
      1,
    ],
    ["a refusal", () => ({ outcome: "refusal", errors: ["refused"] }), "unknown", 1],
    [
      "a failed step",
      () => ({ outcome: "error", cause: "auth", errors: ["not logged in"] }),
      "auth",
      1,
    ],
  ];
  for (const [label, handler, cause, runs] of unavailable) {
    it(`O5: ${label} counts as high and waits for the Operator, not blocked`, async () => {
      const h = await harness({
        config: autoMergeConfig(),
        handlers: { ...simpleHandlers(buildStep(COPY_CHANGE_FILES)), riskClassifier: handler },
      });
      const { id, record } = await startTask(h, "Change the welcome text");
      expect(record.state).toBe("human_review");
      expect(record.note).toMatch(
        new RegExp(`^Risk high: the classifier did not answer \\(${cause}\\)\\. Waiting`),
      );
      expect(classifierCalls(h)).toBe(runs);
      expect(await riskOf(h, id)).toMatchObject({
        rules: { level: "low" },
        model: { status: "failed" },
        final: "high",
      });
      expect((await gateOf(h, id)).blockers).toEqual(["classifier_unavailable"]);
      const run = RunStateSchema.parse(await readJson(h, id, "run.json"));
      expect(run.lastFailure).toMatchObject({ step: "risk", machine: "riskClassifier", cause });
      expect(run.blockedFrom).toBeUndefined();
      expect(await readJson(h, id, "06-risk/round-1/meta.json")).toBeDefined();
      // An unchanged head is never classified twice.
      expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("human_review");
      expect(classifierCalls(h)).toBe(runs);
    });
  }

  it("O5: a task with no budget left skips the classifier without blocking", async () => {
    const h = await harness({
      config: autoMergeConfig(),
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        codeReviewer: () => ({
          structuredOutput: { summary: "Reviewed.", findings: [] },
          costUsd: 1,
        }),
      },
    });
    const { id, record } = await startTask(h, "Change the welcome text", { budgetUsd: 1 });
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(/^Risk high: the classifier did not run \(Budget exhausted: /);
    expect(classifierCalls(h)).toBe(0);
    expect(await riskOf(h, id)).toMatchObject({
      model: { status: "skipped_budget" },
      final: "high",
    });
    expect((await gateOf(h, id)).blockers).toEqual(["classifier_unavailable"]);
  });

  it("O6: the daily cap defers the task at risk; approve meanwhile merges with model not_run", async () => {
    let now = new Date(2026, 11, 7, 10, 0, 0);
    const h = await harness({
      config: { ...testConfig({ dailyBudgetUsd: 1 }), risk: { autoMerge: true } },
      ledger: true,
      now: () => now,
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        codeReviewer: () => ({
          structuredOutput: { summary: "Reviewed.", findings: [] },
          costUsd: 1,
        }),
      },
    });
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("risk");
    expect(record.notBefore).toBe(new Date(2026, 11, 8).toISOString());
    expect(classifierCalls(h)).toBe(0);

    const approved = await h.orchestrator.approveChange(h.env.tenantId, id, {
      decidedBy: OPERATOR,
    });
    expect(approved.status).toBe("merged");
    expect(await riskOf(h, id)).toMatchObject({
      rules: { level: "low" },
      model: { status: "not_run" },
      final: "low",
    });
    expect(await gateOf(h, id)).toMatchObject({
      conclusion: "action_required",
      blockers: ["auto_merge_off"],
    });
    expect(MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"))).toMatchObject(
      {
        decision: "approved",
        role: "operator",
        risk: { final: "low", modelStatus: "not_run", model: null, gate: "action_required" },
      },
    );
    expect((await stateSequence(h, id)).slice(-3)).toEqual(["risk", "human_review", "merged"]);
    now = new Date(2026, 11, 8, 1, 0, 0);
    expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("done");
    expect(classifierCalls(h)).toBe(0);
  });

  it("O6: after midnight the deferred task is classified", async () => {
    let now = new Date(2026, 11, 7, 10, 0, 0);
    const h = await harness({
      config: { ...testConfig({ dailyBudgetUsd: 1 }), risk: { autoMerge: false } },
      ledger: true,
      now: () => now,
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        codeReviewer: () => ({
          structuredOutput: { summary: "Reviewed.", findings: [] },
          costUsd: 1,
        }),
      },
    });
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("risk");
    now = new Date(2026, 11, 8, 0, 5, 0);
    const after = await h.orchestrator.run(h.env.tenantId, id);
    expect(after.state).toBe("human_review");
    expect(classifierCalls(h)).toBe(1);
    expect(await riskOf(h, id)).toMatchObject({ model: { status: "classified" }, final: "low" });
    expect((await gateOf(h, id)).blockers).toEqual(["auto_merge_off"]);
  });

  it("O10: each off switch gives auto_merge_off", async () => {
    const lowNote = /^Risk low, not merged automatically: automatic merge is off\. Waiting/;
    // The factory config (the harness default).
    const config = await harness({ handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)) });
    const a = await startTask(config, "Change the welcome text");
    expect(a.record.note).toMatch(lowNote);
    expect((await gateOf(config, a.id)).blockers).toEqual(["auto_merge_off"]);

    // The environment.
    const envOff = await harness({
      config: autoMergeConfig(),
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
    });
    (envOff.env as { autoMergeOff: boolean }).autoMergeOff = true;
    const b = await startTask(envOff, "Change the welcome text");
    expect(b.record.note).toMatch(lowNote);

    // The product.
    const product = await harness({
      config: autoMergeConfig(),
      repoFiles: { "brain/factory.json": JSON.stringify({ risk: { autoMerge: false } }) },
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
    });
    const c = await startTask(product, "Change the welcome text");
    expect(c.record.note).toMatch(lowNote);

    // The task.
    const task = await harness({
      config: autoMergeConfig(),
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
    });
    const created = await task.orchestrator.createTask({
      text: "Change the welcome text",
      project: task.project,
      autoMerge: false,
    });
    const d = await task.orchestrator.run(task.env.tenantId, created.task.id);
    expect(d.state).toBe("human_review");
    expect(d.note).toMatch(lowNote);
    for (const [h, id] of [
      [config, a.id],
      [envOff, b.id],
      [product, c.id],
      [task, created.task.id],
    ] as const) {
      expect(await gateOf(h, id)).toMatchObject({ risk: "low", blockers: ["auto_merge_off"] });
      expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe("chore: init");
    }
  });

  it("O10: the critical list is read at the base commit, so a task cannot change its own judgment", async () => {
    const h = await harness({
      config: autoMergeConfig(),
      repoFiles: {
        "brain/factory.json": JSON.stringify({ risk: { critical: ["src/components/**"] } }),
      },
      handlers: simpleHandlers(
        buildStep({ ...COPY_CHANGE_FILES, "brain/factory.json": JSON.stringify({}) }),
      ),
    });
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("human_review");
    const risk = await riskOf(h, id);
    expect(risk.final).toBe("high");
    expect(risk.rules.hits.map((hit) => hit.rule)).toEqual(expect.arrayContaining(["H5", "H7"]));
    expect(await readJson(h, id, "06-risk/round-1/input.json")).toMatchObject({
      criticalGlobs: ["src/components/**"],
    });
  });

  it("O11: after a reject the new head is classified again", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers([buildStep(passingFiles(1)), fixBuilder()]),
        riskClassifier: [() => riskReply("low"), () => riskReply("medium")],
      },
    });
    const { id } = await startTask(h, "Add a greeting helper");
    const first = await riskOf(h, id);
    await h.orchestrator.rejectChange(h.env.tenantId, id, {
      decidedBy: OPERATOR,
      comments: "Rename part1.",
    });
    expect(MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"))).toMatchObject(
      {
        decision: "changes_requested",
        risk: { final: "medium", model: "low" },
      },
    );
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    const second = await riskOf(h, id);
    expect(second.round).toBe(3);
    expect(second.headSha).not.toBe(first.headSha);
    expect(second.model).toMatchObject({ status: "classified", level: "medium" });
    const lines = ((await h.runLog.readText(ref(h, id), "06-risk/risks.jsonl")) ?? "")
      .trim()
      .split("\n");
    expect(lines).toHaveLength(2);
    expect(classifierCalls(h)).toBe(2);
    expect(await readJson(h, id, "06-risk/round-3/meta.json")).toBeDefined();
  });

  for (const from of ["risk", "automerge"] as const) {
    it(`O12: unblock from ${from} goes to risk and reuses the classification`, async () => {
      const h = await harness({ handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)) });
      const { id } = await startTask(h, "Change the welcome text");
      expect(classifierCalls(h)).toBe(1);
      await h.store.transition(h.env.tenantId, id, "human_review", "blocked", "simulated block");
      const run = RunStateSchema.parse(await readJson(h, id, "run.json"));
      await h.runLog.writeJson(ref(h, id), "run.json", { ...run, blockedFrom: from }, "internal");
      await h.orchestrator.unblock(h.env.tenantId, id);
      const unblocked = await h.store.get(h.env.tenantId, id);
      expect(unblocked?.state).toBe("risk");
      expect(RunStateSchema.parse(await readJson(h, id, "run.json")).blockedFrom).toBeUndefined();
      expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("human_review");
      expect(classifierCalls(h)).toBe(1);
      const ws = RunStateSchema.parse(await readJson(h, id, "run.json")).workspace;
      expect(ws && existsSync(ws.path)).toBe(true);
    });
  }
});
