import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CostSummarySchema, type StepMeta, type Task } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { FsRunLog } from "../../adapters/src/index.js";
import {
  activeDurationMs,
  addBudgetCommand,
  addBudgetUsd,
  capFor,
  checkLimits,
  computeCost,
  cutStepNote,
  readMetas,
  reserveFor,
  reserveNote,
  STEP_RESERVE_USD,
  spent,
  stepReserve,
  writeCost,
} from "../src/index.js";
import {
  analysis,
  type Harness,
  makeHarness,
  normalized,
  point,
  readJson,
  testConfig,
} from "./helpers.js";

const task: Task = {
  id: "T-0007",
  tenantId: "local",
  projectId: "demo",
  source: "manual",
  kind: "feature",
  title: "Budget",
  description: "",
  attachments: [],
  priority: "normal",
  requestedBy: "operator",
  budgetUsd: 2,
  previews: { mode: "off" },
  language: "en",
  createdAt: "2026-12-06T00:00:00.000Z",
};

function meta(overrides: Partial<StepMeta>): StepMeta {
  return {
    schemaVersion: 1,
    taskId: task.id,
    tenantId: "local",
    projectId: "demo",
    step: "analyze",
    machine: "supervisor",
    attempt: 1,
    model: "claude-fable-5-2",
    modelsUsed: ["claude-fable-5-2"],
    promptVersion: "abc",
    startedAt: "2026-12-06T00:00:00.000Z",
    finishedAt: "2026-12-06T00:00:01.000Z",
    durationMs: 1000,
    tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
    costUsd: 0.25,
    numTurns: 1,
    result: "success",
    deniedToolCalls: 0,
    ...overrides,
  };
}

describe("budget", () => {
  const dirs: string[] = [];
  let h: Harness | undefined;
  afterEach(async () => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    await h?.dispose();
    h = undefined;
  });

  it("derives spend from every meta file, retries included, with the Supervisor separate", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apptoria-budget-"));
    dirs.push(dir);
    const runLog = new FsRunLog({ runsDir: dir });
    const ref = { tenantId: "local", taskId: task.id };
    await runLog.writeJson(
      ref,
      "intake/meta.json",
      meta({ machine: "normalizer", step: "normalize", costUsd: 0.01 }),
      "internal",
    );
    await runLog.writeJson(
      ref,
      "00-analysis/round-1/meta.attempt-1.json",
      meta({ costUsd: 0.4 }),
      "internal",
    );
    await runLog.writeJson(
      ref,
      "00-analysis/round-1/meta.json",
      meta({ attempt: 2, costUsd: 0.5 }),
      "internal",
    );
    await runLog.writeJson(
      ref,
      "02-build/I1-a1/meta.json",
      meta({ machine: "builder", step: "build", costUsd: 0.75, durationMs: 5000 }),
      "internal",
    );
    await runLog.writeJson(ref, "02-build/I1-a1/build-report.json", { costUsd: 99 }, "internal");
    await runLog.writeJson(
      ref,
      "03-verify/I1-a1/ci-report.json",
      {
        schemaVersion: 1,
        taskId: task.id,
        incrementId: "I1",
        attempt: 1,
        headSha: "abc",
        commandsResolvedFrom: "base",
        checks: [{ name: "test", status: "passed", durationMs: 2000, outputTail: "" }],
        passed: true,
      },
      "internal",
    );

    const metas = await readMetas(runLog, ref);
    expect(metas).toHaveLength(4);
    expect(spent(metas)).toBeCloseTo(1.66, 10);
    const cost = await writeCost(runLog, ref, task);
    expect(CostSummarySchema.parse(await runLog.readJson(ref, "cost.json"))).toEqual(cost);
    expect(cost.totalUsd).toBeCloseTo(1.66, 10);
    expect(cost.supervisorUsd).toBeCloseTo(0.9, 10);
    expect(cost.byMachine.builder).toBeCloseTo(0.75, 10);
    expect(cost.activeDurationMs).toBe(1000 * 3 + 5000 + 2000);
    expect(activeDurationMs(metas, 0)).toBe(8000);
  });

  it("caps a run at the machine cap and at what is left of the task budget", () => {
    const config = testConfig();
    expect(capFor(config, "supervisor", 10)).toBe(3);
    expect(capFor(config, "supervisor", 1.2)).toBe(1.2);
    expect(capFor(config, "builder", -1)).toBe(0);
  });

  it("blocks when the budget is exhausted or the active duration is over the limit", async () => {
    const config = testConfig({ maxTaskDurationMinutes: 1 });
    const base = { schemaVersion: 1 as const, taskId: task.id, supervisorUsd: 0, byMachine: {} };
    expect(
      checkLimits({ ...base, budgetUsd: 2, totalUsd: 1.995, activeDurationMs: 0 }, config),
    ).toEqual({
      ok: false,
      note: "Budget exhausted: spent $2.00 of $2.00",
    });
    expect(
      checkLimits({ ...base, budgetUsd: 2, totalUsd: 0.5, activeDurationMs: 61_000 }, config),
    ).toEqual({ ok: false, note: "Active duration limit reached: 1 of 1 minutes" });
    expect(
      checkLimits({ ...base, budgetUsd: 2, totalUsd: 0.5, activeDurationMs: 59_000 }, config).ok,
    ).toBe(true);
  });

  it("has a reserve for every step class (milestone 8 item 15)", () => {
    expect(STEP_RESERVE_USD).toMatchObject({
      analysis: 1.5,
      plan: 2.0,
      light: 0.6,
      refresh: 0.4,
      build: 3.0,
      fix: 1.5,
      reviewer: 0.35,
      approver: 0.3,
      risk: 0.2,
      learning: 0.4,
    });
    const defaults = { ...testConfig(), budget: undefined };
    expect(stepReserve(defaults, "build")).toBe(3);
    expect(stepReserve({ budget: { stepReserveUsd: { build: 4 } } }, "build")).toBe(4);
    expect(stepReserve({ budget: { stepReserveUsd: { build: 4 } } }, "fix")).toBe(1.5);
    // Parallel reviewers reserve the sum of those that run.
    expect(reserveFor(defaults, ["reviewer", "reviewer", "reviewer"])).toBe(1.05);
    expect(reserveFor(defaults, "refresh")).toBe(0.4);
  });

  it("rounds the budget to add up to the next 0.50, at least 0.50", () => {
    expect(addBudgetUsd(3, 2.47)).toBe(1);
    expect(addBudgetUsd(3, 2.5)).toBe(0.5);
    expect(addBudgetUsd(3, 2.9)).toBe(0.5);
    expect(addBudgetUsd(1.5, 0)).toBe(1.5);
    expect(addBudgetUsd(1.5, -0.2)).toBe(1.5);
    expect(addBudgetUsd(0.1 + 0.2 + 1.2, 0)).toBe(1.5);
    expect(addBudgetCommand("T-0042", 1)).toBe("apptoria resume T-0042 --add-budget 1.00");
  });

  it("blocks before a step whose reserve does not fit, with the exact command", () => {
    const config = { ...testConfig(), budget: undefined };
    const base = { schemaVersion: 1 as const, taskId: task.id, supervisorUsd: 0, byMachine: {} };
    const cost = { ...base, budgetUsd: 4, totalUsd: 2, activeDurationMs: 0 };
    expect(checkLimits(cost, config, { taskId: task.id, steps: "plan" }).ok).toBe(true);
    expect(checkLimits(cost, config, { taskId: task.id, steps: "build" })).toEqual({
      ok: false,
      note: "Budget reserve: the next step (build) needs about $3.00 and $2.00 is left. Nothing done so far is lost. Run: apptoria resume T-0007 --add-budget 3.50 (about what the rest of the task needs)",
      reserve: { reserveUsd: 3, remainingUsd: 2, addUsd: 3.5 },
    });
    const reviewers = checkLimits(cost, config, {
      taskId: task.id,
      steps: ["reviewer", "reviewer", "reviewer", "reviewer", "reviewer", "reviewer"],
    });
    expect(reviewers.ok).toBe(false);
    expect(reviewers.ok ? "" : reviewers.note).toContain(
      "the next step (6 reviewer steps) needs about $2.10",
    );
    // An exhausted budget keeps its words and gets the command.
    const spentAll = { ...base, budgetUsd: 2, totalUsd: 2, activeDurationMs: 0 };
    expect(checkLimits(spentAll, config, { taskId: task.id, steps: "risk" })).toMatchObject({
      ok: false,
      note: "Budget exhausted: spent $2.00 of $2.00. Nothing done so far is lost. Run: apptoria resume T-0007 --add-budget 1.00",
    });
    // Without a reserve the old minimum applies.
    expect(checkLimits(cost, config).ok).toBe(true);
  });

  it("writes the reserve and cut-step notes", () => {
    expect(
      reserveNote({
        taskId: "T-0001",
        steps: ["scope", "approver"],
        reserveUsd: 0.6,
        remainingUsd: 0.2,
      }),
    ).toBe(
      "Budget reserve: the next step (scope, approver) needs about $0.60 and $0.20 is left. Nothing done so far is lost. Run: apptoria resume T-0001 --add-budget 0.50",
    );
    const cost = {
      schemaVersion: 1 as const,
      taskId: "T-0001",
      supervisorUsd: 0,
      byMachine: {},
      budgetUsd: 5,
      totalUsd: 5,
      activeDurationMs: 0,
    };
    expect(cutStepNote(cost, "T-0001", 3)).toBe(
      "Budget exhausted: spent $5.00 of $5.00. Work already committed stays. Run: apptoria resume T-0001 --add-budget 3.00",
    );
    expect(cutStepNote(cost, "T-0001", undefined)).toBe("Budget exhausted: spent $5.00 of $5.00");
  });

  it("blocks a task before the Supervisor runs when the normalizer used the whole budget", async () => {
    h = await makeHarness({
      handlers: {
        normalizer: () => ({ ...normalized(), costUsd: 0.05 }),
        "supervisor:analyze": () => ({ structuredOutput: analysis([point("P1")]) }),
      },
    });
    const created = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
      budgetUsd: 0.055,
    });
    const record = await h.orchestrator.run(h.env.tenantId, created.task.id);
    expect(record.state).toBe("blocked");
    expect(record.note).toBe(
      "Budget exhausted: spent $0.05 of $0.06. Nothing done so far is lost. Run: apptoria resume T-0001 --add-budget 0.50",
    );
    expect(h.runner.requests.map((r) => r.machine)).toEqual(["normalizer"]);
    const cost = await computeCost(
      h.runLog,
      { tenantId: h.env.tenantId, taskId: created.task.id },
      created.task,
    );
    expect(cost.totalUsd).toBeCloseTo(0.05, 10);
    expect(await readJson(h, created.task.id, "cost.json")).toBeDefined();
  });

  it("blocks when the active duration limit is reached", async () => {
    h = await makeHarness({
      config: testConfig({ maxTaskDurationMinutes: 1 }),
      handlers: {
        normalizer: () => ({ ...normalized(), durationMs: 120_000 }),
      },
    });
    const created = await h.orchestrator.createTask({ text: "Slow", project: h.project });
    const record = await h.orchestrator.run(h.env.tenantId, created.task.id);
    expect(record.state).toBe("blocked");
    expect(record.note).toBe("Active duration limit reached: 2 of 1 minutes");
  });
});
