import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NewPreview } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { schemaVersionOf } from "../src/sqlite/open.js";
import { MIGRATIONS } from "../src/sqlite/schema.js";
import { SqlitePreviewStore } from "../src/sqlite/sqlite-preview-store.js";

function newPreview(over: Partial<NewPreview> = {}): NewPreview {
  return {
    tenantId: "local",
    taskId: "T-0001",
    projectId: "shop",
    unitId: "I1",
    incrementId: "I1",
    commitSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    trigger: "per_milestone",
    requestedBy: "factory",
    requestedAt: "2026-12-08T10:00:00.000Z",
    expiresAt: "2026-12-22T10:00:00.000Z",
    ...over,
  };
}

/** Milestone 6 test Q10. */
describe("migration 6 and SqlitePreviewStore (Q10)", () => {
  let dir: string;
  let path: string;
  let store: SqlitePreviewStore | undefined;
  const ref = { tenantId: "local", taskId: "T-0001" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "apptoria-m6-db-"));
    path = join(dir, "factory.db");
  });

  afterEach(async () => {
    await store?.close();
    store = undefined;
    rmSync(dir, { recursive: true, force: true });
  });

  const open = () => {
    store = new SqlitePreviewStore({ path });
    return store;
  };

  it("migrates a milestone 5 database: the table exists, existing rows are untouched", () => {
    const old = new DatabaseSync(path);
    for (const sql of MIGRATIONS.slice(0, 5)) old.exec(sql);
    old.exec("PRAGMA user_version = 5");
    old.exec(
      `INSERT INTO tasks (tenant_id, id, project_id, state, priority, payload, note, created_at, updated_at, dispatch)
       VALUES ('local', 'T-0001', 'shop', 'building', 'normal', '{}', 'kept', 'x', 'x', 'runner')`,
    );
    old.exec(
      `INSERT INTO factory_meta (tenant_id, key, value) VALUES ('local', 'intake_cursor:github_issue', 'c1')`,
    );
    old.close();

    open();
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(6);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(schemaVersionOf(db)).toBe(MIGRATIONS.length);
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((t) => t.name);
      expect(tables).toContain("previews");
      expect(db.prepare("SELECT state, note, dispatch FROM tasks").get()).toEqual({
        state: "building",
        note: "kept",
        dispatch: "runner",
      });
      expect(db.prepare("SELECT value FROM factory_meta").get()).toEqual({ value: "c1" });
    } finally {
      db.close();
    }
  });

  it("allocates P1, P2 per task, independently per task, and finds by unit and commit", async () => {
    const s = open();
    const p1 = await s.create(newPreview());
    const p2 = await s.create(newPreview({ unitId: "I2", incrementId: "I2", commitSha: "c" }));
    const other = await s.create(newPreview({ taskId: "T-0002" }));
    expect([p1.previewId, p2.previewId, other.previewId]).toEqual(["P1", "P2", "P1"]);
    expect(p1).toMatchObject({
      status: "preparing",
      desired: "stopped",
      worktree: false,
      prepared: false,
      notified: false,
      failureRecorded: false,
    });
    expect(p1.port).toBeUndefined();
    expect((await s.find(ref, "I2", "c"))?.previewId).toBe("P2");
    expect(await s.find(ref, "I2", "a".repeat(40))).toBeUndefined();
    expect((await s.get(ref, "P1"))?.unitId).toBe("I1");
    expect(await s.get(ref, "P9")).toBeUndefined();
    for (let i = 3; i <= 10; i++) await s.create(newPreview({ commitSha: `x${i}` }));
    expect((await s.list("local", { taskId: "T-0001" })).map((p) => p.previewId)).toEqual([
      "P1",
      "P2",
      "P3",
      "P4",
      "P5",
      "P6",
      "P7",
      "P8",
      "P9",
      "P10",
    ]);
    expect((await s.create(newPreview())).previewId).toBe("P11");
  });

  it("updates with a compare and set and clears with null", async () => {
    const s = open();
    await s.create(newPreview());
    const requested = await s.update(
      ref,
      "P1",
      { status: "preparing" },
      {
        status: "requested",
        desired: "running",
      },
    );
    expect(requested).toMatchObject({ status: "requested", desired: "running" });
    expect(await s.update(ref, "P1", { status: "preparing" }, { status: "starting" })).toBe(
      undefined,
    );
    const running = await s.update(
      ref,
      "P1",
      { status: "requested" },
      {
        status: "running",
        port: 4300,
        url: "http://localhost:4300",
        pid: 123,
        runnerId: "r1",
        worktree: true,
        prepared: true,
        startedAt: "2026-12-08T10:01:00.000Z",
      },
    );
    expect(running).toMatchObject({ port: 4300, pid: 123, worktree: true, prepared: true });
    const stopped = await s.update(
      ref,
      "P1",
      { status: "running" },
      {
        status: "stopped",
        pid: null,
        reason: "operator",
      },
    );
    expect(stopped?.pid).toBeUndefined();
    expect(stopped?.port).toBe(4300);
    expect(stopped?.reason).toBe("operator");
  });

  it("filters the list by status, desired, and project", async () => {
    const s = open();
    await s.create(newPreview());
    await s.create(newPreview({ taskId: "T-0002", projectId: "blog" }));
    await s.update(
      { tenantId: "local", taskId: "T-0002" },
      "P1",
      { status: "preparing" },
      {
        status: "requested",
        desired: "running",
      },
    );
    expect((await s.list("local", { statuses: ["requested"] })).map((p) => p.taskId)).toEqual([
      "T-0002",
    ]);
    expect((await s.list("local", { desired: "stopped" })).map((p) => p.taskId)).toEqual([
      "T-0001",
    ]);
    expect((await s.list("local", { projectId: "blog" })).length).toBe(1);
    expect(await s.list("local", { statuses: [] })).toEqual([]);
    expect(await s.list("other")).toEqual([]);
  });

  it("never changes a removed row, and sets desired for a whole task", async () => {
    const s = open();
    await s.create(newPreview());
    await s.create(newPreview({ commitSha: "c2" }));
    await s.create(newPreview({ commitSha: "c3" }));
    await s.update(ref, "P1", { status: "preparing" }, { status: "removed", desired: "removed" });
    await s.setDesired(ref, "P1", "running");
    expect((await s.get(ref, "P1"))?.desired).toBe("removed");
    await s.setDesired(ref, "P2", "running");
    expect((await s.get(ref, "P2"))?.desired).toBe("running");
    await s.setDesired(ref, "P2", "stopped", "operator");
    expect(await s.get(ref, "P2")).toMatchObject({ desired: "stopped", reason: "operator" });

    await s.setDesired(ref, "P2", "running");
    // P3 already wants stopped and P1 is removed: only P2 changes.
    expect(await s.setDesiredForTask(ref, "stopped", "operator")).toBe(1);
    expect(await s.setDesiredForTask(ref, "removed", "merged")).toBe(2);
    expect((await s.list("local", { taskId: "T-0001" })).map((p) => p.desired)).toEqual([
      "removed",
      "removed",
      "removed",
    ]);
    // A stop does not undo a removal that was asked for.
    expect(await s.setDesiredForTask(ref, "stopped", "operator")).toBe(0);
    expect((await s.get(ref, "P2"))?.reason).toBe("merged");
  });

  it("keeps the product counter", async () => {
    const s = open();
    const shop = { tenantId: "local", projectId: "shop" };
    expect(await s.bumpProjectCounter(shop)).toBe(1);
    expect(await s.bumpProjectCounter(shop)).toBe(2);
    expect(await s.bumpProjectCounter({ tenantId: "local", projectId: "blog" })).toBe(1);
    await s.resetProjectCounter(shop);
    expect(await s.bumpProjectCounter(shop)).toBe(1);
  });
});
