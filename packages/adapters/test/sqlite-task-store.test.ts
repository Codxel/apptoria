import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NewTask } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { SqliteTaskStore } from "../src/sqlite/sqlite-task-store.js";

function newTask(overrides: Partial<NewTask> = {}): NewTask {
  return {
    tenantId: "local",
    projectId: "demo",
    source: "manual",
    kind: "feature",
    title: "Add a health endpoint",
    description: "",
    attachments: [],
    priority: "normal",
    requestedBy: "operator",
    budgetUsd: 10,
    previews: { mode: "off" },
    language: "en",
    ...overrides,
  };
}

describe("SqliteTaskStore", () => {
  let store: SqliteTaskStore;
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 6, 0, 0, tick++));

  afterEach(async () => {
    await store.close();
  });

  it("starts empty and migrated", async () => {
    store = new SqliteTaskStore({ path: ":memory:", now });
    expect(store.schemaVersion).toBe(1);
    expect(await store.list("local")).toEqual([]);
  });

  it("assigns sequential IDs per tenant", async () => {
    store = new SqliteTaskStore({ path: ":memory:", now });
    const a = await store.create(newTask());
    const b = await store.create(newTask());
    const c = await store.create(newTask({ tenantId: "acme" }));
    expect([a.task.id, b.task.id, c.task.id]).toEqual(["T-0001", "T-0002", "T-0001"]);
    expect(a.state).toBe("queued");
    expect(await store.list("local")).toHaveLength(2);
    expect(await store.get("acme", "T-0002")).toBeUndefined();
  });

  it("transitions only from the expected state and records events", async () => {
    store = new SqliteTaskStore({ path: ":memory:", now });
    const { task } = await store.create(newTask());
    expect(await store.transition("local", task.id, "building", "verifying")).toBeUndefined();
    const moved = await store.transition("local", task.id, "queued", "blocked", "budget exhausted");
    expect(moved?.state).toBe("blocked");
    expect(moved?.note).toBe("budget exhausted");
    const events = await store.events("local", task.id);
    expect(events.map((e) => [e.from, e.to])).toEqual([
      [null, "queued"],
      ["queued", "blocked"],
    ]);
  });

  it("filters by state and project", async () => {
    store = new SqliteTaskStore({ path: ":memory:", now });
    await store.create(newTask());
    const other = await store.create(newTask({ projectId: "shop" }));
    await store.transition("local", other.task.id, "queued", "cancelled");
    expect((await store.list("local", { projectId: "shop" })).map((r) => r.task.id)).toEqual([
      "T-0002",
    ]);
    expect((await store.list("local", { states: ["queued"] })).map((r) => r.task.id)).toEqual([
      "T-0001",
    ]);
  });

  it("claims urgent tasks first, then oldest, and never twice", async () => {
    store = new SqliteTaskStore({ path: ":memory:", now });
    await store.create(newTask({ title: "first" }));
    await store.create(newTask({ title: "urgent", priority: "urgent" }));
    await store.create(newTask({ title: "low", priority: "low" }));
    const claimed = [];
    for (let i = 0; i < 4; i++) claimed.push((await store.claimNext("local"))?.task.title);
    expect(claimed).toEqual(["urgent", "first", "low", undefined]);
    expect(await store.activeCount("local")).toBe(3);
  });

  it("does not count tasks waiting on a human as active", async () => {
    store = new SqliteTaskStore({ path: ":memory:", now });
    await store.create(newTask());
    const claimed = await store.claimNext("local");
    expect(await store.activeCount("local")).toBe(1);
    await store.transition("local", claimed?.task.id ?? "", "analyzing", "awaiting_answers");
    expect(await store.activeCount("local")).toBe(0);
  });

  it("persists across reopen", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "apptoria-")), "nested", "factory.db");
    const first = new SqliteTaskStore({ path, now });
    await first.create(newTask());
    await first.close();
    store = new SqliteTaskStore({ path, now });
    expect((await store.list("local")).map((r) => r.task.id)).toEqual(["T-0001"]);
    expect((await store.create(newTask())).task.id).toBe("T-0002");
  });
});
