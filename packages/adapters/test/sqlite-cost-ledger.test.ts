import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NewTask, SpendEntry } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteCostLedger } from "../src/sqlite/sqlite-cost-ledger.js";
import { SqliteTaskStore } from "../src/sqlite/sqlite-task-store.js";

function spend(overrides: Partial<SpendEntry> = {}): SpendEntry {
  return {
    tenantId: "local",
    taskId: "T-0001",
    projectId: "shop",
    machine: "builder",
    step: "build",
    provider: "anthropic",
    model: "claude-opus-5-5",
    startedAt: "2026-12-07T10:00:00.000Z",
    finishedAt: "2026-12-07T10:05:00.000Z",
    costUsd: 1,
    inputTokens: 100,
    outputTokens: 10,
    cacheReadTokens: 5,
    cacheCreationTokens: 1,
    result: "success",
    ...overrides,
  };
}

describe("SqliteCostLedger (Q6)", () => {
  let ledger: SqliteCostLedger | undefined;
  afterEach(async () => {
    await ledger?.close();
    ledger = undefined;
  });

  const rows = [
    spend(),
    spend({
      machine: "supervisor",
      step: "analyze",
      model: "claude-fable-5-2",
      startedAt: "2026-12-06T10:00:00.000Z",
      finishedAt: "2026-12-06T10:01:00.000Z",
      costUsd: 0.5,
    }),
    spend({
      taskId: "T-0002",
      projectId: "blog",
      startedAt: "2026-11-20T10:00:00.000Z",
      finishedAt: "2026-11-20T10:01:00.000Z",
      costUsd: 2,
    }),
    // A milestone 1 meta: no provider.
    spend({
      taskId: "T-0002",
      projectId: "blog",
      machine: "normalizer",
      step: "normalize",
      model: "claude-haiku-5-5",
      startedAt: "2026-11-20T09:00:00.000Z",
      finishedAt: "2026-11-20T09:00:01.000Z",
      costUsd: 0.25,
      provider: "",
    }),
    spend({ tenantId: "acme", costUsd: 100, startedAt: "2026-12-07T11:00:00.000Z" }),
  ].map((e) => {
    if (e.provider === "") {
      const { provider: _p, ...rest } = e;
      return rest;
    }
    return e;
  });

  it("records idempotently and totals by tenant, time range, project, and task", async () => {
    ledger = new SqliteCostLedger({ path: ":memory:" });
    await ledger.record(rows);
    await ledger.record(rows);
    await ledger.record([]);
    expect(await ledger.total({ tenantId: "local" })).toBe(3.75);
    expect(await ledger.total({ tenantId: "acme" })).toBe(100);
    expect(await ledger.total({ tenantId: "local", since: "2026-12-06T10:01:00.000Z" })).toBe(1.5);
    expect(await ledger.total({ tenantId: "local", until: "2026-12-06T10:01:00.000Z" })).toBe(2.25);
    expect(await ledger.total({ tenantId: "local", projectId: "blog" })).toBe(2.25);
    expect(await ledger.total({ tenantId: "local", taskId: "T-0001" })).toBe(1.5);
    expect(await ledger.total({ tenantId: "nobody" })).toBe(0);
  });

  it("summarizes by every grouping, largest first", async () => {
    ledger = new SqliteCostLedger({ path: ":memory:" });
    await ledger.record(rows);
    const keys = async (by: Parameters<SqliteCostLedger["summarize"]>[0]["by"]) =>
      (await ledger?.summarize({ tenantId: "local", by }))?.map((r) => [r.key, r.costUsd]);
    expect(await keys("task")).toEqual([
      ["T-0002", 2.25],
      ["T-0001", 1.5],
    ]);
    expect(await keys("project")).toEqual([
      ["blog", 2.25],
      ["shop", 1.5],
    ]);
    expect(await keys("machine")).toEqual([
      ["builder", 3],
      ["supervisor", 0.5],
      ["normalizer", 0.25],
    ]);
    expect(await keys("provider")).toEqual([
      ["anthropic", 3.5],
      [null, 0.25],
    ]);
    expect(await keys("model")).toEqual([
      ["claude-opus-5-5", 3],
      ["claude-fable-5-2", 0.5],
      ["claude-haiku-5-5", 0.25],
    ]);
    const months = await ledger.summarize({ tenantId: "local", by: "month" });
    expect(months.map((r) => r.key)).toEqual(["2026-11", "2026-12"]);
    expect(months[0]).toMatchObject({
      costUsd: 2.25,
      steps: 2,
      inputTokens: 200,
      outputTokens: 20,
    });
    const days = await ledger.summarize({ tenantId: "local", by: "day" });
    expect(days.reduce((s, r) => s + r.costUsd, 0)).toBe(3.75);
    expect(days.every((r) => /^\d{4}-\d\d-\d\d$/.test(r.key ?? ""))).toBe(true);
    const filtered = await ledger.summarize({ tenantId: "local", by: "task", projectId: "shop" });
    expect(filtered.map((r) => r.key)).toEqual(["T-0001"]);
  });

  it("lists a task's rows in order and keeps the backfill flag per tenant", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apptoria-ledger-"));
    const path = join(dir, "factory.db");
    ledger = new SqliteCostLedger({ path });
    await ledger.record(rows);
    const entries = await ledger.entries("local", "T-0002");
    expect(entries.map((e) => e.machine)).toEqual(["normalizer", "builder"]);
    expect(entries[0]?.provider).toBeUndefined();
    expect(entries[1]).toEqual(rows[2]);
    expect(await ledger.backfilled("local")).toBe(false);
    await ledger.markBackfilled("local");
    await ledger.close();
    ledger = new SqliteCostLedger({ path });
    expect(await ledger.backfilled("local")).toBe(true);
    expect(await ledger.backfilled("acme")).toBe(false);
  });
});

describe("SqliteTaskStore.patchTask", () => {
  it("changes the budget in the payload, sets the note, and refuses an unknown task", async () => {
    const store = new SqliteTaskStore({ path: ":memory:" });
    try {
      const input: NewTask = {
        tenantId: "local",
        projectId: "shop",
        source: "manual",
        kind: "feature",
        title: "A task",
        description: "",
        attachments: [],
        priority: "normal",
        requestedBy: "operator",
        budgetUsd: 5,
        previews: { mode: "off" },
        language: "en",
      };
      const { task } = await store.create(input);
      const patched = await store.patchTask("local", task.id, { budgetUsd: 8 });
      expect(patched.task.budgetUsd).toBe(8);
      expect((await store.get("local", task.id))?.task.budgetUsd).toBe(8);
      await expect(store.patchTask("local", "T-9999", { budgetUsd: 1 })).rejects.toThrow(
        "not found",
      );
      await expect(store.patchTask("local", task.id, { budgetUsd: -1 })).rejects.toThrow();
      const noted = await store.patchTask("local", task.id, { note: "Approve refused (dirty): x" });
      expect(noted).toMatchObject({ state: "queued", note: "Approve refused (dirty): x" });
      expect(noted.task.budgetUsd).toBe(8);
      expect(await store.events("local", task.id)).toHaveLength(1);
    } finally {
      await store.close();
    }
  });
});
