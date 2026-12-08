import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { MIGRATIONS } from "../src/sqlite/schema.js";
import { SqliteProjectRegistry } from "../src/sqlite/sqlite-project-registry.js";
import { SqliteTaskStore } from "../src/sqlite/sqlite-task-store.js";

const now = () => new Date(Date.UTC(2026, 11, 6, 12, 0, 0));

describe("SqliteProjectRegistry", () => {
  const dirs: string[] = [];
  const tempDb = () => {
    const dir = mkdtempSync(join(tmpdir(), "apptoria-registry-"));
    dirs.push(dir);
    return join(dir, "factory.db");
  };

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("migrates a fresh database to version 2", async () => {
    const registry = new SqliteProjectRegistry({ path: ":memory:", now });
    expect(registry.schemaVersion).toBe(6);
    await registry.close();
  });

  it("migrates a version 1 database and keeps its tasks", async () => {
    const path = tempDb();
    const raw = new DatabaseSync(path);
    raw.exec(MIGRATIONS[0] as string);
    raw.exec("PRAGMA user_version = 1");
    raw.exec(`INSERT INTO task_sequences (tenant_id, last_value) VALUES ('local', 7)`);
    raw.close();

    const registry = new SqliteProjectRegistry({ path, now });
    expect(registry.schemaVersion).toBe(6);
    await registry.upsert({ tenantId: "local", projectId: "demo", location: "/repos/demo" });
    await registry.close();

    const check = new DatabaseSync(path);
    const seq = check.prepare("SELECT last_value FROM task_sequences").get() as {
      last_value: number;
    };
    expect(seq.last_value).toBe(7);
    check.close();
  });

  it("upserts and gets, scoped by tenant", async () => {
    const registry = new SqliteProjectRegistry({ path: ":memory:", now });
    const created = await registry.upsert({
      tenantId: "local",
      projectId: "demo",
      location: "/repos/demo",
    });
    expect(created).toEqual({
      tenantId: "local",
      projectId: "demo",
      location: "/repos/demo",
      createdAt: "2026-12-06T12:00:00.000Z",
    });
    const again = await registry.upsert({
      tenantId: "local",
      projectId: "demo",
      location: "/repos/demo",
    });
    expect(again).toEqual(created);
    expect(await registry.get({ tenantId: "local", projectId: "demo" })).toEqual(created);
    expect(await registry.get({ tenantId: "acme", projectId: "demo" })).toBeUndefined();
    await registry.close();
  });

  it("lists the products of one tenant by id", async () => {
    const registry = new SqliteProjectRegistry({ path: ":memory:", now });
    await registry.upsert({ tenantId: "local", projectId: "zeta", location: "/repos/zeta" });
    await registry.upsert({ tenantId: "local", projectId: "alpha", location: "/repos/alpha" });
    await registry.upsert({ tenantId: "acme", projectId: "other", location: "/repos/other" });
    expect((await registry.list("local")).map((p) => p.projectId)).toEqual(["alpha", "zeta"]);
    expect(await registry.list("nobody")).toEqual([]);
    await registry.close();
  });

  it("records publications and returns them newest first", async () => {
    const registry = new SqliteProjectRegistry({ path: ":memory:", now });
    const row = {
      tenantId: "local",
      projectId: "demo",
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/demo.git",
      ref: "refs/heads/main",
      sha: "abc",
      at: "2026-12-07T10:00:00.000Z",
      by: "operator",
      result: "pushed" as const,
    };
    await registry.recordPublication(row);
    await registry.recordPublication({ ...row, sha: "def", result: "rejected" });
    const ref = { tenantId: "local", projectId: "demo" };
    expect((await registry.publications(ref)).map((p) => p.sha)).toEqual(["def", "abc"]);
    expect(await registry.publications(ref, 1)).toEqual([
      { ...row, sha: "def", result: "rejected" },
    ]);
    expect(await registry.publications({ tenantId: "local", projectId: "other" })).toEqual([]);
    await registry.close();
  });

  it("rejects the same id with another location", async () => {
    const registry = new SqliteProjectRegistry({ path: ":memory:", now });
    await registry.upsert({ tenantId: "local", projectId: "demo", location: "/repos/demo" });
    await expect(
      registry.upsert({ tenantId: "local", projectId: "demo", location: "/repos/other" }),
    ).rejects.toThrow(/already registered/);
    await registry.close();
  });

  it("shares the database file with SqliteTaskStore", async () => {
    const path = tempDb();
    const store = new SqliteTaskStore({ path, now });
    const registry = new SqliteProjectRegistry({ path, now });
    expect(store.schemaVersion).toBe(6);
    expect(registry.schemaVersion).toBe(6);
    await registry.upsert({ tenantId: "local", projectId: "demo", location: "/repos/demo" });
    await registry.close();
    const reopened = new SqliteProjectRegistry({ path, now });
    expect(await reopened.get({ tenantId: "local", projectId: "demo" })).toBeDefined();
    await reopened.close();
    await store.close();
  });
});
