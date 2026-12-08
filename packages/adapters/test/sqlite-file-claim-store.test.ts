import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ClaimEntry } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { schemaVersionOf } from "../src/sqlite/open.js";
import { MIGRATIONS } from "../src/sqlite/schema.js";
import { SqliteFileClaimStore } from "../src/sqlite/sqlite-file-claim-store.js";

const file = (path: string, source: ClaimEntry["source"] = "plan"): ClaimEntry => ({
  path,
  key: path.toLowerCase(),
  kind: "file",
  source,
});
const folder = (path: string): ClaimEntry => ({
  path,
  key: path.toLowerCase(),
  kind: "folder",
  source: "plan",
});
const ref = (taskId: string) => ({ tenantId: "local", taskId });

/** Milestone 7 test TQ1. */
describe("migration 7 and SqliteFileClaimStore (TQ1)", () => {
  let dir: string;
  let path: string;
  const stores: SqliteFileClaimStore[] = [];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "apptoria-m7-db-"));
    path = join(dir, "factory.db");
  });

  afterEach(async () => {
    for (const s of stores.splice(0)) await s.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });

  let clock = Date.UTC(2026, 11, 8, 10, 0, 0);
  const open = () => {
    const store = new SqliteFileClaimStore({ path, now: () => new Date(clock) });
    stores.push(store);
    return store;
  };
  const enter = (
    s: SqliteFileClaimStore,
    taskId: string,
    entries: ClaimEntry[],
    projectId = "shop",
  ) => s.enter({ ref: ref(taskId), projectId, planVersion: 1, entries });

  it("migrates a milestone 6 database: the table exists, existing rows are untouched", () => {
    const old = new DatabaseSync(path);
    for (const sql of MIGRATIONS.slice(0, 6)) old.exec(sql);
    old.exec("PRAGMA user_version = 6");
    old.exec(
      `INSERT INTO tasks (tenant_id, id, project_id, state, priority, payload, note, created_at, updated_at, dispatch)
       VALUES ('local', 'T-0001', 'shop', 'reviewing', 'normal', '{}', 'kept', 'x', 'x', 'runner')`,
    );
    old.close();

    open();
    expect(MIGRATIONS).toHaveLength(7);
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      expect(schemaVersionOf(db)).toBe(7);
      const tables = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
          name: string;
        }[]
      ).map((t) => t.name);
      expect(tables).toContain("file_claims");
      expect(tables).toContain("previews");
      expect(db.prepare("SELECT state, note, dispatch FROM tasks").get()).toEqual({
        state: "reviewing",
        note: "kept",
        dispatch: "runner",
      });
      expect(db.prepare("SELECT COUNT(*) AS n FROM file_claims").get()).toEqual({ n: 0 });
    } finally {
      db.close();
    }
  });

  it("enter twice for one task keeps the seq; a second plan replaces a waiting row's entries", async () => {
    const s = open();
    const first = await enter(s, "T-0001", [file("a.ts")]);
    expect(first.claim).toMatchObject({ seq: 1, status: "holding", planVersion: 1 });
    expect(first.claim.turnAt).toBeDefined();
    const again = await s.enter({
      ref: ref("T-0001"),
      projectId: "shop",
      planVersion: 2,
      entries: [file("b.ts")],
    });
    expect(again.claim).toMatchObject({ seq: 1, status: "holding", planVersion: 2 });
    expect(again.claim.entries.map((e) => e.path)).toEqual(["b.ts"]);
  });

  it("two tasks with a common file: one holds, one waits; with none both hold", async () => {
    const s = open();
    await enter(s, "T-0001", [file("a.ts"), file("x.ts")]);
    const second = await enter(s, "T-0002", [file("A.ts"), file("y.ts")]);
    expect(second.claim).toMatchObject({ seq: 2, status: "waiting" });
    expect(second.claim.turnAt).toBeUndefined();
    expect(second.blockers).toEqual([
      { taskId: "T-0001", seq: 1, status: "holding", paths: ["A.ts"] },
    ]);
    const third = await enter(s, "T-0003", [file("z.ts")]);
    expect(third.claim.status).toBe("holding");
    // Another product with the same path does not wait.
    const other = await enter(s, "T-0004", [file("a.ts")], "blog");
    expect(other.claim.status).toBe("holding");
    expect(await s.blockers(ref("T-0002"))).toEqual(second.blockers);
    expect(await s.blockers(ref("T-0001"))).toEqual([]);
    expect((await s.list("local", { projectId: "shop" })).map((c) => c.taskId)).toEqual([
      "T-0001",
      "T-0002",
      "T-0003",
    ]);
  });

  it("promote walks the line in order, and a promoted row blocks the ones after it", async () => {
    const s = open();
    await enter(s, "T-0001", [file("a.ts")]);
    await enter(s, "T-0002", [file("a.ts"), file("b.ts")]);
    await enter(s, "T-0003", [file("b.ts")]);
    await enter(s, "T-0004", [file("a.ts")]);
    expect((await s.get(ref("T-0003")))?.status).toBe("waiting");
    expect(await s.promote({ tenantId: "local", projectId: "shop" })).toEqual([]);

    clock += 60_000;
    expect(await s.release(ref("T-0001"), "merged")).toBe(true);
    expect(await s.release(ref("T-0001"), "merged")).toBe(false);
    const released = await s.get(ref("T-0001"));
    expect(released).toMatchObject({ status: "released", releaseReason: "merged" });
    const promoted = await s.promote({ tenantId: "local", projectId: "shop" });
    expect(promoted.map((c) => c.taskId)).toEqual(["T-0002"]);
    expect((await s.get(ref("T-0002")))?.turnAt).toBe(new Date(clock).toISOString());
    expect((await s.get(ref("T-0003")))?.status).toBe("waiting");
    expect((await s.get(ref("T-0004")))?.status).toBe("waiting");

    await s.release(ref("T-0002"), "cancelled");
    const next = await s.promote({ tenantId: "local", projectId: "shop" });
    expect(next.map((c) => c.taskId)).toEqual(["T-0003", "T-0004"]);
    expect(await s.list("local", { statuses: ["released"] })).toHaveLength(2);
  });

  it("skip makes a waiting row hold with who and when, keeping its entries", async () => {
    const s = open();
    await enter(s, "T-0001", [file("a.ts")]);
    await enter(s, "T-0002", [file("a.ts")]);
    const skipped = await s.skip(ref("T-0002"), "ana");
    expect(skipped).toMatchObject({ status: "holding", skippedBy: "ana" });
    expect(skipped?.skippedAt).toBe(skipped?.turnAt);
    expect(skipped?.entries.map((e) => e.path)).toEqual(["a.ts"]);
    // A third task on the same file now waits for both.
    const third = await enter(s, "T-0003", [file("a.ts")]);
    expect(third.blockers.map((b) => b.taskId)).toEqual(["T-0001", "T-0002"]);
    expect(await s.skip(ref("T-0009"), "ana")).toBeUndefined();
  });

  it("addEntries adds built entries and returns the open claims they overlap, both ways", async () => {
    const s = open();
    await enter(s, "T-0001", [file("a.ts")]);
    await enter(s, "T-0002", [folder("src/api")]);
    await enter(s, "T-0003", [file("a.ts")]);
    const overlaps = await s.addEntries(ref("T-0001"), [
      file("src/api/orders.ts", "built"),
      file("a.ts", "built"),
    ]);
    expect(overlaps).toEqual([
      { taskId: "T-0002", seq: 2, status: "holding", paths: ["src/api/orders.ts"] },
      { taskId: "T-0003", seq: 3, status: "waiting", paths: ["a.ts"] },
    ]);
    const claim = await s.get(ref("T-0001"));
    expect(claim?.entries.map((e) => `${e.path}:${e.source}`)).toEqual([
      "a.ts:plan",
      "src/api/orders.ts:built",
    ]);
    // A later plan keeps the built entries.
    await s.enter({
      ref: ref("T-0001"),
      projectId: "shop",
      planVersion: 2,
      entries: [file("c.ts")],
    });
    expect((await s.get(ref("T-0001")))?.entries.map((e) => e.path)).toEqual([
      "c.ts",
      "src/api/orders.ts",
    ]);
    expect(await s.addEntries(ref("T-0099"), [file("a.ts")])).toEqual([]);
  });

  it("a waiting row is recomputed on enter: a claim released in between is not waited for", async () => {
    const s = open();
    await enter(s, "T-0001", [file("a.ts")]);
    await enter(s, "T-0002", [file("a.ts")]);
    await s.release(ref("T-0001"), "cancelled");
    const again = await enter(s, "T-0002", [file("a.ts")]);
    expect(again.claim.status).toBe("holding");
    expect(again.blockers).toEqual([]);
  });

  it("marks the stale notice", async () => {
    const s = open();
    await enter(s, "T-0001", [file("a.ts")]);
    await s.markStaleNotified(ref("T-0001"));
    expect((await s.get(ref("T-0001")))?.staleNotifiedAt).toBe(new Date(clock).toISOString());
  });
});

// TQ2: real processes contend for one database file. Needs the built package.
const storeModule = fileURLToPath(
  new URL("../dist/sqlite/sqlite-file-claim-store.js", import.meta.url),
);
const built = existsSync(storeModule);
const FILES = 25;
const CHILDREN = 4;

/** Enters one task per file, all on the same files as the other children, and reports the rows. */
const CHILD = `
const { SqliteFileClaimStore } = await import(process.env.STORE_MODULE);
const store = new SqliteFileClaimStore({ path: process.env.DB_PATH });
const out = [];
for (let i = 0; i < ${FILES}; i++) {
  const taskId = "T-" + process.env.CHILD + String(i).padStart(3, "0");
  const path = "src/f" + i + ".ts";
  const { claim } = await store.enter({
    ref: { tenantId: "local", taskId },
    projectId: "shop",
    planVersion: 1,
    entries: [{ path, key: path, kind: "file", source: "plan" }],
  });
  out.push({ path, taskId, status: claim.status });
}
await store.close();
process.stdout.write(JSON.stringify(out));
`;

function runChild(dbPath: string, child: number): Promise<{ path: string; status: string }[]> {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", CHILD],
      {
        env: {
          ...process.env,
          STORE_MODULE: pathToFileURL(storeModule).href,
          DB_PATH: dbPath,
          CHILD: String(child + 1),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => {
      out += chunk;
    });
    proc.stderr.on("data", (chunk) => {
      err += chunk;
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`child exited with ${code}: ${err}`));
        return;
      }
      try {
        resolve(JSON.parse(out));
      } catch {
        reject(new Error(`child printed no report: ${out} ${err}`));
      }
    });
  });
}

it.skipIf(!process.env.CI)("has the built claim store in CI, so TQ2 never skips", () => {
  expect(built).toBe(true);
});

describe("two stores on one database (TQ2)", () => {
  it("two instances entering overlapping plans: exactly one holds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apptoria-tq2-"));
    const path = join(dir, "factory.db");
    const a = new SqliteFileClaimStore({ path });
    const b = new SqliteFileClaimStore({ path });
    try {
      const entries = [file("docs/guide.md")];
      const [x, y] = await Promise.all([
        a.enter({ ref: ref("T-0001"), projectId: "shop", planVersion: 1, entries }),
        b.enter({ ref: ref("T-0002"), projectId: "shop", planVersion: 1, entries }),
      ]);
      expect([x.claim.status, y.claim.status].sort()).toEqual(["holding", "waiting"]);
      expect(new Set([x.claim.seq, y.claim.seq]).size).toBe(2);
    } finally {
      await a.close();
      await b.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  });

  it.skipIf(!built)(
    "processes entering the same files at once: exactly one holds each file",
    {
      timeout: 120_000,
    },
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "apptoria-tq2p-"));
      const path = join(dir, "factory.db");
      // Create the schema first so the children do not race on the migration.
      await new SqliteFileClaimStore({ path }).close();
      try {
        const reports = await Promise.all(
          Array.from({ length: CHILDREN }, (_, i) => runChild(path, i)),
        );
        for (let i = 0; i < FILES; i++) {
          const statuses = reports.map((r) => r[i]?.status);
          expect(
            statuses.filter((s) => s === "holding"),
            `src/f${i}.ts`,
          ).toHaveLength(1);
          expect(
            statuses.filter((s) => s === "waiting"),
            `src/f${i}.ts`,
          ).toHaveLength(CHILDREN - 1);
        }
        const store = new SqliteFileClaimStore({ path });
        const rows = await store.list("local");
        await store.close();
        expect(new Set(rows.map((r) => r.seq)).size).toBe(rows.length);
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
      }
    },
  );
});
