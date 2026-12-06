import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CostSummarySchema, type StepMeta, type Task } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { FsRunLog } from "../../adapters/src/index.js";
import {
  activeDurationMs,
  capFor,
  checkLimits,
  computeCost,
  readMetas,
  spent,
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
    expect(record.note).toBe("Budget exhausted: spent $0.05 of $0.06");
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
