import { DatabaseSync } from "node:sqlite";
import { CostSummarySchema, TaskSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteCostLedger } from "../../adapters/src/index.js";
import {
  backfillSpend,
  dailyCapUsd,
  dailyGate,
  nextLocalMidnight,
  readMetas,
  spent,
  startOfLocalDay,
  toSpendEntry,
} from "../src/index.js";
import {
  analysis,
  buildStep,
  cleanReviewers,
  type Harness,
  makeHarness,
  normalized,
  passingFiles,
  point,
  readJson,
  ref,
  simpleHandlers,
  spec,
  testConfig,
} from "./helpers.js";
import { makeRunnerHarness } from "./runner-helpers.js";

/** Noon today, local time: spend recorded "today" stays today whatever the test's time zone. */
function noonToday(): Date {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0);
}

function entry(taskId: string, at: Date, costUsd: number) {
  return {
    tenantId: "local",
    taskId,
    projectId: "demo",
    machine: "builder",
    step: "build",
    provider: "anthropic",
    model: "m",
    startedAt: at.toISOString(),
    finishedAt: at.toISOString(),
    costUsd,
    inputTokens: 1,
    outputTokens: 1,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    result: "success",
  };
}

describe("daily cap helpers", () => {
  it("reads the cap from the environment over the config, 0 meaning none", () => {
    const config = testConfig({ dailyBudgetUsd: 30 });
    expect(dailyCapUsd(config, {})).toBe(30);
    expect(dailyCapUsd(config, { dailyBudgetUsd: 5 })).toBe(5);
    expect(dailyCapUsd(config, { dailyBudgetUsd: 0 })).toBeUndefined();
    expect(dailyCapUsd(testConfig(), {})).toBeUndefined();
  });

  it("gates at the cap and returns what is left today", () => {
    expect(dailyGate(29.5, 30)).toEqual({ ok: true, remainingUsd: 0.5 });
    expect(dailyGate(30, 30)).toEqual({
      ok: false,
      note: "Daily spend cap reached: $30.00 of $30.00",
    });
    expect(dailyGate(29.995, 30).ok).toBe(false);
  });

  it("computes local midnights", () => {
    const at = new Date(2026, 11, 7, 15, 30);
    expect(startOfLocalDay(at)).toEqual(new Date(2026, 11, 7));
    expect(nextLocalMidnight(at)).toEqual(new Date(2026, 11, 8));
    expect(nextLocalMidnight(new Date(2026, 11, 31, 23, 59))).toEqual(new Date(2027, 0, 1));
  });
});

describe("daily cap in the gate (R7)", { timeout: 120_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("defers to local midnight instead of blocking, with one notice", async () => {
    const now = noonToday();
    h = await makeHarness({
      handlers: simpleHandlers(buildStep(passingFiles(1))),
      config: testConfig({ dailyBudgetUsd: 1 }),
      ledger: true,
      now: () => now,
    });
    await h.ledger?.record([entry("T-0999", now, 1)]);
    const created = await h.orchestrator.createTask({ text: "greeting", project: h.project });
    const record = await h.orchestrator.run("local", created.task.id);
    expect(record.state).toBe("analyzing");
    expect(record.notBefore).toBe(nextLocalMidnight(now).toISOString());
    expect(record.waitReason).toBe("Daily spend cap reached: $1.01 of $1.00");
    expect(h.notifier.notices).toEqual([
      {
        taskId: created.task.id,
        level: "info",
        message: `${created.task.id} waits until local midnight: Daily spend cap reached: $1.01 of $1.00`,
      },
    ]);
    expect(h.runner.requests.filter((r) => r.machine === "supervisor")).toHaveLength(0);
    const events = (await h.runLog.readText(ref(h, created.task.id), "events.jsonl")) ?? "";
    expect(events).toContain("Daily spend cap reached: $1.01 of $1.00; waits until");
  });

  it("caps a step at the minimum of the machine cap, the task remainder, and today's remainder", async () => {
    const now = noonToday();
    h = await makeHarness({
      handlers: simpleHandlers(buildStep(passingFiles(1))),
      config: testConfig({ dailyBudgetUsd: 1.5 }),
      ledger: true,
      now: () => now,
    });
    await h.ledger?.record([entry("T-0999", now, 1)]);
    const created = await h.orchestrator.createTask({ text: "greeting", project: h.project });
    await h.orchestrator.run("local", created.task.id);
    const analyze = h.runner.requests.find((r) => r.machine === "supervisor");
    // Machine cap 3, task remainder 9.99, today's remainder 1.5 - 1.01.
    expect(analyze?.maxBudgetUsd).toBeCloseTo(0.49, 5);
  });

  it("records every meta in the ledger and backfills the same rows from the run folder (C1)", async () => {
    h = await makeHarness({
      handlers: {
        ...cleanReviewers(),
        normalizer: () => normalized(),
        "supervisor:analyze": () => ({
          structuredOutput: analysis([
            point("P1", { source: { kind: "user", quote: "greeting" } }),
          ]),
        }),
        "supervisor:plan": () => ({ structuredOutput: spec(2) }),
        builder: [buildStep(passingFiles(1), { costUsd: 0.5 }), buildStep(passingFiles(2))],
      },
      ledger: true,
    });
    const ledger = h.ledger as SqliteCostLedger;
    const created = await h.orchestrator.createTask({
      text: "greeting",
      project: h.project,
      budgetUsd: 0.53,
    });
    const id = created.task.id;
    const blocked = await h.orchestrator.run("local", id);
    expect(blocked.state).toBe("blocked");
    expect(blocked.note).toBe(
      "Budget exhausted: spent $0.53 of $0.53. Nothing done so far is lost. Run: apptoria resume T-0001 --add-budget 0.50",
    );

    // addBudget raises the budget everywhere and the normal unblock continues the run.
    const raised = await h.orchestrator.addBudget("local", id, 2, "operator");
    expect(raised.task.budgetUsd).toBe(2.53);
    expect(TaskSchema.parse(await readJson(h, id, "task.json")).budgetUsd).toBe(2.53);
    expect(CostSummarySchema.parse(await readJson(h, id, "cost.json")).budgetUsd).toBe(2.53);
    const events = (await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "";
    expect(events).toContain("Budget raised by operator by $2.00: $0.53 to $2.53");
    await expect(h.orchestrator.addBudget("local", id, 0, "operator")).rejects.toThrow("positive");
    await h.orchestrator.unblock("local", id);
    const done = await h.orchestrator.run("local", id);
    expect(done.state).toBe("human_review");

    const metas = await readMetas(h.runLog, ref(h, id));
    const rows = await ledger.entries("local", id);
    expect(rows).toEqual(
      metas
        .map(toSpendEntry)
        .sort(
          (a, b) => a.startedAt.localeCompare(b.startedAt) || a.machine.localeCompare(b.machine),
        ),
    );
    const total = await ledger.total({ tenantId: "local" });
    expect(total).toBeCloseTo(spent(metas), 10);

    // A rebuild from the files gives the same totals.
    const db = new DatabaseSync(h.env.dbPath);
    db.exec("DELETE FROM spend");
    db.close();
    expect(await ledger.total({ tenantId: "local" })).toBe(0);
    expect(await backfillSpend({ store: h.store, runLog: h.runLog, ledger }, "local")).toBe(
      metas.length,
    );
    expect(await ledger.total({ tenantId: "local" })).toBeCloseTo(total, 10);
    // A second rescan adds nothing.
    await backfillSpend({ store: h.store, runLog: h.runLog, ledger }, "local");
    expect(await ledger.entries("local", id)).toHaveLength(metas.length);
  });
});

describe("daily cap in the loop (R7)", () => {
  it("claims nothing over the cap and claims again after local midnight", async () => {
    const r = await makeRunnerHarness();
    const ledger = new SqliteCostLedger({ path: ":memory:" });
    try {
      r.deps.ledger = ledger;
      r.deps.dailyCapUsd = 1;
      await ledger.record([entry("T-0999", r.clock.now(), 1.25)]);
      const id = await r.task();
      await r.tick();
      await r.tick();
      expect(r.runner.started).toHaveLength(0);
      expect(r.state.statusNote).toMatch(
        /^paused: daily cap \$1\.25 of \$1\.00, resumes \d{4}-\d\d-\d\d 00:00$/,
      );
      expect(r.logs.filter((l) => l.startsWith("Claims paused"))).toHaveLength(1);

      r.clock.advance(24 * 3600_000);
      await r.tick();
      expect(r.runner.started.map((w) => w.claim.lease.taskId)).toEqual([id]);
      expect(r.state.statusNote).toBeUndefined();
      expect(r.logs).toContain("Claims resumed: under the daily cap");
    } finally {
      await ledger.close();
      await r.close();
    }
  });
});
