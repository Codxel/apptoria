import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BrainEntryRow, FailureRecord } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { schemaVersionOf } from "../src/sqlite/open.js";
import { MIGRATIONS } from "../src/sqlite/schema.js";
import { SqliteBrainEntryIndex } from "../src/sqlite/sqlite-brain-entry-index.js";
import { SqliteFailureStore } from "../src/sqlite/sqlite-failure-store.js";
import { SqliteIntakeLedger } from "../src/sqlite/sqlite-intake-ledger.js";

function record(over: Partial<FailureRecord> & Pick<FailureRecord, "id">): FailureRecord {
  const taskId = over.id.split("#")[0] as string;
  return {
    schemaVersion: 1,
    taskId,
    tenantId: "local",
    projectId: "shop",
    at: "2026-12-07T10:00:00.000Z",
    kind: "tool_denied",
    machine: "builder",
    step: "build",
    denied: [{ tool: "Bash", ruleId: "B13", count: 2 }],
    summary: "Command npx vitest is not allowed",
    signature: "aaaaaaaaaaaaaaaa",
    class: "guidance",
    classRule: "G1",
    ...over,
  };
}

/** Milestone 5 test Q8. */
describe("migration 5 and the learning tables", () => {
  let dir: string;
  let path: string;
  const closers: { close(): Promise<void> }[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "apptoria-m5-db-"));
    path = join(dir, "factory.db");
  });

  afterEach(async () => {
    for (const c of closers.splice(0)) await c.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function open<T extends { close(): Promise<void> }>(value: T): T {
    closers.push(value);
    return value;
  }

  it("migrates a milestone 4 database: the three tables exist, existing rows are untouched", () => {
    const old = new DatabaseSync(path);
    for (const sql of MIGRATIONS.slice(0, 4)) old.exec(sql);
    old.exec("PRAGMA user_version = 4");
    old.exec(
      `INSERT INTO tasks (tenant_id, id, project_id, state, priority, payload, note, created_at, updated_at, dispatch)
       VALUES ('local', 'T-0001', 'shop', 'done', 'normal', '{}', 'Merged; nothing recorded (milestone 5)', 'x', 'x', 'manual')`,
    );
    old.exec(
      `INSERT INTO projects (tenant_id, project_id, location, created_at) VALUES ('local', 'shop', '/r', 'x')`,
    );
    old.close();

    open(new SqliteFailureStore({ path }));
    expect(MIGRATIONS.length).toBeGreaterThanOrEqual(5);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(schemaVersionOf(db)).toBe(MIGRATIONS.length);
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((t) => t.name);
      expect(tables).toEqual(
        expect.arrayContaining(["failure_records", "brain_entries", "intake_items"]),
      );
      expect(db.prepare("SELECT state, note FROM tasks WHERE id = 'T-0001'").get()).toEqual({
        state: "done",
        note: "Merged; nothing recorded (milestone 5)",
      });
      expect(db.prepare("SELECT location FROM projects").get()).toEqual({ location: "/r" });
    } finally {
      db.close();
    }
  });

  it("SqliteFailureStore records idempotently, lists, counts, and marks learned", async () => {
    const store = open(new SqliteFailureStore({ path }));
    const r1 = record({ id: "T-0001#1", at: "2026-12-07T10:00:00.000Z" });
    const r2 = record({ id: "T-0001#2", at: "2026-12-07T10:01:00.000Z" });
    const r3 = record({ id: "T-0002#1", taskId: "T-0002", at: "2026-12-07T11:00:00.000Z" });
    const other = record({
      id: "T-0003#1",
      taskId: "T-0003",
      projectId: "blog",
      at: "2026-12-07T12:00:00.000Z",
    });
    const defect = record({
      id: "T-0002#2",
      taskId: "T-0002",
      class: "defect",
      classRule: "D3",
      kind: "step_failed",
      cause: "tool_refused",
      result: "error",
      denied: [],
      signature: "bbbbbbbbbbbbbbbb",
      at: "2026-12-07T11:30:00.000Z",
    });
    await store.record([r1, r2, r3, other, defect]);
    await store.record([{ ...r1, summary: "changed" }]);

    const pending = await store.pendingGuidance({ tenantId: "local", projectId: "shop" }, 10);
    expect(pending.map((r) => r.id)).toEqual(["T-0001#1", "T-0001#2", "T-0002#1"]);
    expect(pending[0]).toEqual(r1);
    expect(await store.pendingGuidance({ tenantId: "local", projectId: "shop" }, 2)).toHaveLength(
      2,
    );

    expect(await store.countBySignature("local", "aaaaaaaaaaaaaaaa")).toEqual({
      records: 4,
      tasks: 3,
      projects: 2,
    });
    expect(
      await store.countBySignature("local", "aaaaaaaaaaaaaaaa", "2026-12-07T10:30:00.000Z"),
    ).toEqual({ records: 2, tasks: 2, projects: 2 });
    expect(await store.countBySignature("other", "aaaaaaaaaaaaaaaa")).toEqual({
      records: 0,
      tasks: 0,
      projects: 0,
    });

    await store.markLearned("local", ["T-0001#1", "T-0001#2"], "T-0002");
    await store.markLearned("local", ["T-0001#1"], "T-0002", "brain/lessons/x.md");
    await store.markLearned("local", ["T-0001#1"], "T-0004");
    expect(
      (await store.pendingGuidance({ tenantId: "local", projectId: "shop" }, 10)).map((r) => r.id),
    ).toEqual(["T-0002#1"]);

    const all = await store.list("local", {});
    expect(all.map((r) => r.id)).toEqual([
      "T-0003#1",
      "T-0002#2",
      "T-0002#1",
      "T-0001#2",
      "T-0001#1",
    ]);
    expect(all.find((r) => r.id === "T-0001#1")).toMatchObject({
      learnedBy: "T-0004",
      lessonPath: "brain/lessons/x.md",
    });
    expect((await store.list("local", { class: "defect" })).map((r) => r.id)).toEqual(["T-0002#2"]);
    expect((await store.list("local", { projectId: "blog" })).map((r) => r.id)).toEqual([
      "T-0003#1",
    ]);
    expect(
      (await store.list("local", { since: "2026-12-07T11:00:00.000Z", limit: 2 })).map((r) => r.id),
    ).toEqual(["T-0003#1", "T-0002#2"]);
    expect((await store.list("local", { class: "defect" }))[0]).toMatchObject({
      cause: "tool_refused",
      result: "error",
    });
  });

  it("SqliteBrainEntryIndex upserts and filters", async () => {
    const index = open(new SqliteBrainEntryIndex({ path }));
    const row = (over: Partial<BrainEntryRow>): BrainEntryRow => ({
      tenantId: "local",
      taskId: "T-0001",
      entryId: "E1",
      projectId: "shop",
      layer: "project",
      kind: "decision",
      level: "approval",
      status: "pending_approval",
      title: "Notes in JSON",
      updatedAt: "2026-12-07T10:00:00.000Z",
      ...over,
    });
    await index.upsert([
      row({}),
      row({ entryId: "E10", kind: "lesson", level: "auto", status: "pending_apply", title: "L" }),
      row({ entryId: "E2", kind: "glossary_term", level: "auto", status: "duplicate", title: "T" }),
      row({ taskId: "T-0002", projectId: "blog", status: "pending_approval" }),
    ]);
    expect((await index.list("local", {})).map((r) => `${r.taskId}/${r.entryId}`)).toEqual([
      "T-0002/E1",
      "T-0001/E1",
      "T-0001/E2",
      "T-0001/E10",
    ]);
    const waiting = await index.list("local", {
      projectId: "shop",
      statuses: ["pending_approval", "pending_apply"],
    });
    expect(waiting.map((r) => r.entryId)).toEqual(["E1", "E10"]);
    expect(await index.list("local", { statuses: [] })).toEqual([]);
    await index.upsert([
      row({
        status: "applied",
        path: "brain/decisions/0002-notes.md",
        updatedAt: "2026-12-07T11:00:00.000Z",
      }),
    ]);
    expect((await index.list("local", { taskId: "T-0001" }))[0]).toEqual(
      row({
        status: "applied",
        path: "brain/decisions/0002-notes.md",
        updatedAt: "2026-12-07T11:00:00.000Z",
      }),
    );
    expect((await index.list("local", { taskId: "T-0001" }))[1]).not.toHaveProperty("path");
  });

  it("SqliteIntakeLedger finds and links, the first link winning", async () => {
    const ledger = open(new SqliteIntakeLedger({ path }));
    expect(await ledger.find("local", "github_issue", "42")).toBeUndefined();
    await ledger.link("local", "github_issue", "42", "T-0007", "2026-12-07T10:00:00.000Z");
    await ledger.link("local", "github_issue", "42", "T-0008", "2026-12-07T10:05:00.000Z");
    expect(await ledger.find("local", "github_issue", "42")).toBe("T-0007");
    expect(await ledger.find("local", "sentry", "42")).toBeUndefined();
    expect(await ledger.find("other", "github_issue", "42")).toBeUndefined();
  });

  it("SqliteIntakeLedger keeps one poll cursor per tenant and source", async () => {
    const ledger = open(new SqliteIntakeLedger({ path }));
    expect(await ledger.cursor("local", "github_issue")).toBeUndefined();
    await ledger.setCursor("local", "github_issue", "c1");
    await ledger.setCursor("local", "github_issue", "c2");
    await ledger.setCursor("local", "sentry", "s1");
    expect(await ledger.cursor("local", "github_issue")).toBe("c2");
    expect(await ledger.cursor("local", "sentry")).toBe("s1");
    expect(await ledger.cursor("other", "github_issue")).toBeUndefined();
  });
});
