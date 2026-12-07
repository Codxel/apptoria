import { spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";
import { openDatabase, schemaVersionOf } from "../src/sqlite/open.js";
import { MIGRATIONS } from "../src/sqlite/schema.js";
import { SqliteTaskStore } from "../src/sqlite/sqlite-task-store.js";

// Q5 (design 13): real processes contend for one database file. Needs the built package.
const storeModule = fileURLToPath(new URL("../dist/sqlite/sqlite-task-store.js", import.meta.url));
const built = existsSync(storeModule);

const CHILDREN = 4;
const CLAIMS = 200;
const MAX_ACTIVE = 3;

/** Claims and releases CLAIMS leases, then prints a JSON report on stdout. */
const CHILD = `
const { SqliteTaskStore } = await import(process.env.STORE_MODULE);
const store = new SqliteTaskStore({ path: process.env.DB_PATH });
const states = ["queued", "analyzing", "building"];
const max = Number(process.env.MAX_ACTIVE);
let claims = 0, empty = 0, overCapacity = 0;
const errors = [];
while (claims < ${CLAIMS} && empty < 100000) {
  try {
    const claim = await store.claimNext({
      tenantId: "local",
      owner: { kind: "runner", runnerId: "r" + process.pid, host: "pc", pid: process.pid },
      leaseMs: 60000,
      runnableStates: states,
      maxActive: max,
    });
    if (!claim) { empty++; continue; }
    claims++;
    if ((await store.activeCount("local")) > max) overCapacity++;
    await store.release(claim.lease.leaseId, "settled");
  } catch (error) {
    errors.push(String(error && error.message ? error.message : error));
    if (errors.length > 5) break;
  }
}
await store.close();
process.stdout.write(JSON.stringify({ claims, overCapacity, errors }));
`;

type Report = { claims: number; overCapacity: number; errors: string[] };

function runChild(dbPath: string): Promise<Report> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", CHILD],
      {
        env: {
          ...process.env,
          STORE_MODULE: pathToFileURL(storeModule).href,
          DB_PATH: dbPath,
          MAX_ACTIVE: String(MAX_ACTIVE),
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stderr.on("data", (chunk) => {
      err += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`child exited with ${code}: ${err}`));
        return;
      }
      try {
        resolve(JSON.parse(out) as Report);
      } catch {
        reject(new Error(`child printed no report: ${out} ${err}`));
      }
    });
  });
}

it.skipIf(!process.env.CI)("has the built adapters in CI, so the process tests never skip", () => {
  expect(built).toBe(true);
});

describe.skipIf(!built)("SQLite queue across processes (Q5)", () => {
  it("never leases a task twice, never exceeds maxActive, and surfaces no busy error", {
    timeout: 180_000,
  }, async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "apptoria-q5-")), "factory.db");
    const store = new SqliteTaskStore({ path: dbPath });
    try {
      for (let i = 0; i < 6; i++) {
        const { task } = await store.create({
          tenantId: "local",
          projectId: "demo",
          source: "manual",
          kind: "feature",
          title: `Task ${i}`,
          description: "",
          attachments: [],
          priority: "normal",
          requestedBy: "operator",
          budgetUsd: 10,
          previews: { mode: "off" },
          language: "en",
        });
        await store.enqueue("local", task.id);
      }
      const reports = await Promise.all(Array.from({ length: CHILDREN }, () => runChild(dbPath)));
      for (const report of reports) {
        expect(report.errors).toEqual([]);
        expect(report.overCapacity).toBe(0);
        expect(report.claims).toBe(CLAIMS);
      }
      expect(await store.activeCount("local")).toBe(0);
      for (const record of await store.list("local")) expect(record.state).toBe("queued");
    } finally {
      await store.close();
    }
  });
});

/** Takes the write lock on a new database, says so, and holds it for HOLD_MS. */
const HOLDER = `
const { DatabaseSync } = await import("node:sqlite");
const db = new DatabaseSync(process.env.DB_PATH);
db.exec("BEGIN EXCLUSIVE; CREATE TABLE held (x);");
process.stdout.write("locked\\n");
setTimeout(() => { db.exec("COMMIT"); db.close(); }, Number(process.env.HOLD_MS));
`;

describe("opening the database while another process holds a lock", () => {
  it("waits for the lock instead of failing with database is locked", async () => {
    const dbPath = join(mkdtempSync(join(tmpdir(), "apptoria-open-")), "factory.db");
    const holder = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", HOLDER],
      {
        env: { ...process.env, DB_PATH: dbPath, HOLD_MS: "500" },
        stdio: ["ignore", "pipe", "inherit"],
        windowsHide: true,
      },
    );
    const exited = new Promise<number | null>((resolve) => holder.on("close", resolve));
    try {
      await new Promise<void>((resolve, reject) => {
        holder.stdout.on("data", (chunk: Buffer) => {
          if (chunk.toString().includes("locked")) resolve();
        });
        holder.on("error", reject);
        holder.on("close", () => reject(new Error("the lock holder exited early")));
      });
      // Switching to WAL needs the lock the holder has: the busy timeout must already apply.
      const db = openDatabase(dbPath);
      try {
        expect(schemaVersionOf(db)).toBe(MIGRATIONS.length);
        const mode = db.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
        expect(mode.journal_mode).toBe("wal");
      } finally {
        db.close();
      }
      expect(await exited).toBe(0);
    } finally {
      holder.kill();
    }
  });
});
