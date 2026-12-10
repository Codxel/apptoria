import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NewTask } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PruneRefusedError, pruneTaskRows, TASK_TABLES } from "../src/sqlite/sqlite-task-prune.js";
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

type Column = { name: string; type: string; notnull: number; pk: number };

/** One row in `table` for the task, every required column filled with a unique value. */
function insertRow(
  db: DatabaseSync,
  table: string,
  taskId: string,
  overrides: Record<string, string | number | null> = {},
): void {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as Column[];
  const values: Record<string, string | number | null> = {};
  for (const c of columns) {
    if (c.name === "seq" && c.pk === 1) continue;
    if (c.name === "tenant_id") values[c.name] = "local";
    else if (c.name === "task_id") values[c.name] = taskId;
    else if (c.notnull === 1) {
      values[c.name] = /INT|REAL/.test(c.type) ? 1 : `${table}-${taskId}-${c.name}`;
    }
  }
  Object.assign(values, overrides);
  const names = Object.keys(values);
  db.prepare(
    `INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
  ).run(...names.map((n) => values[n] ?? null));
}

function countOf(db: DatabaseSync, table: string, column: string, taskId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ? AND ${column} = ?`)
    .get("local", taskId) as { n: number };
  return Number(row.n);
}

describe("pruneTaskRows", () => {
  let dir: string;
  let path: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "apptoria-prune-"));
    path = join(dir, "factory.db");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  /** Three tasks: T-0001 done, T-0002 cancelled, T-0003 still queued; a row of each in every table. */
  async function seed(): Promise<void> {
    const store = new SqliteTaskStore({ path });
    try {
      for (let i = 0; i < 3; i++) await store.create(newTask());
      await store.transition("local", "T-0001", "queued", "done");
      await store.transition("local", "T-0002", "queued", "cancelled");
    } finally {
      await store.close();
    }
    const db = new DatabaseSync(path);
    try {
      for (const id of ["T-0001", "T-0002", "T-0003"]) {
        for (const { table } of TASK_TABLES) {
          if (table === "tasks" || table === "task_events") continue;
          const extra: Record<string, string | number> = {};
          if (table === "task_leases") extra.released_at = "2026-12-01T00:00:00.000Z";
          if (table === "spend") extra.cost_usd = 0.25;
          insertRow(db, table, id, extra);
        }
      }
    } finally {
      db.close();
    }
  }

  it("lists every table that has a task_id column", async () => {
    await new SqliteTaskStore({ path }).close();
    const db = new DatabaseSync(path);
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      const withTaskId = tables
        .map((t) => t.name)
        .filter((name) =>
          (db.prepare(`PRAGMA table_info(${name})`).all() as Column[]).some(
            (c) => c.name === "task_id",
          ),
        );
      const listed = TASK_TABLES.map((t) => t.table);
      expect(listed[0]).toBe("tasks");
      expect([...withTaskId].sort()).toEqual(listed.filter((t) => t !== "tasks").sort());
    } finally {
      db.close();
    }
  });

  it("removes every row of the tasks in all tables, sums their spend, and keeps the rest", async () => {
    await seed();
    const result = pruneTaskRows({ path, tenantId: "local", taskIds: ["T-0001", "T-0002"] });
    expect(result.spendUsd).toBeCloseTo(0.5);
    expect(result.lastSequence).toBe(3);
    expect(result.rows.tasks).toBe(2);
    expect(result.rows.task_events).toBe(4);
    expect(result.rows.spend).toBe(2);
    const db = new DatabaseSync(path);
    try {
      for (const { table, column } of TASK_TABLES) {
        expect(countOf(db, table, column, "T-0001"), table).toBe(0);
        expect(countOf(db, table, column, "T-0002"), table).toBe(0);
        expect(countOf(db, table, column, "T-0003"), table).toBeGreaterThan(0);
      }
    } finally {
      db.close();
    }
  });

  it("never hands out a pruned id again, even when every task was pruned", async () => {
    const store = new SqliteTaskStore({ path });
    try {
      await store.create(newTask());
      await store.create(newTask());
      await store.transition("local", "T-0001", "queued", "done");
      await store.transition("local", "T-0002", "queued", "cancelled");
      pruneTaskRows({ path, tenantId: "local", taskIds: ["T-0001", "T-0002"] });
      expect(await store.list("local")).toEqual([]);
      const next = await store.create(newTask());
      expect(next.task.id).toBe("T-0003");
    } finally {
      await store.close();
    }
  });

  it("refuses a task that is not finished or is held, and removes nothing", async () => {
    await seed();
    expect(() => pruneTaskRows({ path, tenantId: "local", taskIds: ["T-0001", "T-0003"] })).toThrow(
      PruneRefusedError,
    );
    const db = new DatabaseSync(path);
    try {
      expect(countOf(db, "tasks", "id", "T-0001")).toBe(1);
      expect(countOf(db, "spend", "task_id", "T-0001")).toBe(1);
      insertRow(db, "task_leases", "T-0002", { lease_id: "live-lease" });
    } finally {
      db.close();
    }
    expect(() => pruneTaskRows({ path, tenantId: "local", taskIds: ["T-0002"] })).toThrow(
      /T-0002 is held by a running process/,
    );
  });
});
