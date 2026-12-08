import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { BackupManifestSchema, type NewTask, type Project } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  BackupLockedError,
  createBackup,
  listBackups,
  lockBackups,
  mirrorBackup,
  newestComplete,
  pruneBackups,
  RestoreRefusedError,
  restoreBackup,
  verifyBackup,
} from "../src/backup/fs-backup.js";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { integrityCheck, snapshotTo } from "../src/sqlite/open.js";
import { SqliteProjectRegistry } from "../src/sqlite/sqlite-project-registry.js";
import { SqliteTaskStore } from "../src/sqlite/sqlite-task-store.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

const NEW_TASK: NewTask = {
  tenantId: "local",
  projectId: "demo",
  source: "manual",
  kind: "feature",
  title: "Add a health check",
  description: "",
  attachments: [],
  priority: "normal",
  requestedBy: "operator",
  budgetUsd: 10,
  previews: { mode: "off" },
  language: "en",
};

let base: string;
let home: string;
let dbPath: string;
let runsDir: string;
let backupsDir: string;
let host: LocalGitProjectHost;

beforeEach(() => {
  base = tempBase("apptoria-backup-");
  home = join(base, "home");
  dbPath = join(home, "factory.db");
  runsDir = join(home, "runs");
  backupsDir = join(home, "backups");
  host = new LocalGitProjectHost({ worktreesDir: join(home, "worktrees") });
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

function project(projectId: string, location: string): Project {
  return { tenantId: "local", projectId, location, createdAt: "2026-12-07T00:00:00.000Z" };
}

/** A database with tasks, a live lease, and two registered products; runs with a lock file. */
async function seed(): Promise<{ projects: Project[]; repo: string }> {
  const store = new SqliteTaskStore({ path: dbPath });
  const registry = new SqliteProjectRegistry({ path: dbPath });
  try {
    for (let i = 0; i < 3; i++) await store.create(NEW_TASK);
    await store.claimTask({
      tenantId: "local",
      taskId: "T-0001",
      owner: { kind: "cli", host: "pc", pid: 1 },
      leaseMs: 60_000,
    });
    const repo = makeRepo(base, "demo");
    sh(repo, "branch", "factory/T-0001-health");
    sh(repo, "tag", "v1");
    await registry.upsert({ tenantId: "local", projectId: "demo", location: repo });
    await registry.upsert({
      tenantId: "local",
      projectId: "gone",
      location: join(base, "no-such-repo"),
    });
    writeIn(runsDir, "T-0001/run.json", '{"state":"building"}\n');
    writeIn(runsDir, "T-0001/events.jsonl", '{"to":"building"}\n');
    writeIn(runsDir, "T-0001/.lock", '{"pid":1}');
    writeIn(runsDir, "T-0001/02-build/meta.json.tmp", "half");
    writeIn(runsDir, "T-0002/task.json", "{}\n");
    return { projects: await registry.list("local"), repo };
  } finally {
    await store.close();
    await registry.close();
  }
}

function backup(projects: Project[], now?: () => Date) {
  return createBackup({
    backupsDir,
    dbPath,
    runsDir,
    tenantId: "local",
    build: "0.0.0+test",
    trigger: "manual",
    projects,
    host,
    liveTasks: ["T-0001"],
    ...(now ? { now } : {}),
  });
}

function count(path: string, table: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe("backup (B1)", () => {
  it("snapshots the database, copies runs without locks, bundles products, and writes the manifest", async () => {
    const { projects, repo } = await seed();
    const demoOnly = projects.filter((p) => p.projectId === "demo");
    const result = await backup(demoOnly);
    expect(result.manifest.status).toBe("complete");
    expect(result.dir).toBe(join(backupsDir, result.id));
    expect(existsSync(`${result.dir}.partial`)).toBe(false);
    expect(
      BackupManifestSchema.parse(
        JSON.parse(readFileSync(join(result.dir, "manifest.json"), "utf8")),
      ),
    ).toEqual(result.manifest);

    const copy = join(result.dir, "factory.db");
    expect(integrityCheck(copy)).toMatchObject({ ok: true, detail: "ok" });
    for (const table of ["tasks", "task_events", "task_leases", "projects"]) {
      expect(count(copy, table)).toBe(count(dbPath, table));
    }
    expect(result.manifest.database.schemaVersion).toBeGreaterThan(0);
    expect(result.manifest.liveTasks).toEqual(["T-0001"]);
    expect(result.manifest.excluded.some((e) => e.startsWith(".env"))).toBe(true);

    expect(existsSync(join(result.dir, "runs", "T-0001", "run.json"))).toBe(true);
    expect(existsSync(join(result.dir, "runs", "T-0001", ".lock"))).toBe(false);
    expect(existsSync(join(result.dir, "runs", "T-0001", "02-build", "meta.json.tmp"))).toBe(false);
    expect(result.manifest.runs.files).toBe(3);

    const demo = result.manifest.projects[0];
    expect(demo).toMatchObject({ projectId: "demo", status: "bundled", refs: 3, dirty: false });
    const bundle = join(result.dir, "projects", "demo.bundle");
    expect(sh(repo, "bundle", "verify", bundle)).toBeDefined();
    expect(await verifyBackup(result.dir)).toEqual({ ok: true, problems: [] });
  });

  it("a missing product makes the backup partial; a dirty one is recorded", async () => {
    const { projects, repo } = await seed();
    writeFileSync(join(repo, "README.md"), "# Edited\n");
    const result = await backup(projects);
    expect(result.manifest.status).toBe("partial");
    const byId = Object.fromEntries(result.manifest.projects.map((p) => [p.projectId, p]));
    expect(byId.gone?.status).toBe("missing");
    expect(byId.demo).toMatchObject({ status: "bundled", dirty: true });
    expect(result.manifest.problems.join(" ")).toContain("gone");
  });

  it("verify finds a changed or missing file", async () => {
    const { projects } = await seed();
    const result = await backup(projects.filter((p) => p.projectId === "demo"));
    writeFileSync(join(result.dir, "runs", "T-0002", "task.json"), "{changed}\n");
    rmSync(join(result.dir, "projects", "demo.bundle"));
    const check = await verifyBackup(result.dir);
    expect(check.ok).toBe(false);
    expect(check.problems.join("\n")).toContain("runs/T-0002/task.json");
    expect(check.problems.join("\n")).toContain("projects/demo.bundle: missing");
  });

  it("one backup at a time", async () => {
    const lock = await lockBackups(backupsDir);
    await expect(lockBackups(backupsDir)).rejects.toBeInstanceOf(BackupLockedError);
    await lock.release();
    const again = await lockBackups(backupsDir);
    await again.release();
  });

  it("retention keeps N complete backups, never the only complete one, and cleans old .partial folders", async () => {
    const { projects } = await seed();
    const demo = projects.filter((p) => p.projectId === "demo");
    let t = Date.parse("2026-12-01T03:00:00.000Z");
    const tick = () => {
      t += 3600_000;
      return new Date(t);
    };
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await backup(demo, tick)).id);
    // A partial backup newer than every complete one, and an old unfinished folder.
    const partial = (await backup(projects, tick)).id;
    const stale = join(backupsDir, "20261101-000000Z.partial");
    mkdirSync(stale);
    const old = new Date(Date.now() - 2 * 24 * 3600_000);
    utimesSync(stale, old, old);
    const fresh = join(backupsDir, "20261207-000000Z.partial");
    mkdirSync(fresh);

    const deleted = await pruneBackups(backupsDir, 2);
    expect(deleted.sort()).toEqual([ids[0], ids[1], "20261101-000000Z.partial"].sort());
    const left = (await listBackups(backupsDir)).map((b) => b.id);
    expect(left).toEqual([partial, ids[3], ids[2]]);
    expect(existsSync(fresh)).toBe(true);
    expect((await newestComplete(backupsDir))?.id).toBe(ids[3]);

    // The only complete backup is never deleted, whatever keep says.
    for (const id of [ids[2]]) rmSync(join(backupsDir, id as string), { recursive: true });
    expect(await pruneBackups(backupsDir, 1)).toEqual([]);
    expect((await listBackups(backupsDir)).map((b) => b.id)).toEqual([partial, ids[3]]);
  });

  it("mirrors to a second folder and verifies it; a missing target fails and the local backup stands", async () => {
    const { projects } = await seed();
    const result = await backup(projects.filter((p) => p.projectId === "demo"));
    const target = join(base, "offsite");
    mkdirSync(target);
    const mirrored = await mirrorBackup({ dir: result.dir, target, home, keep: 30 });
    expect(mirrored).toMatchObject({ status: "mirrored", dir: join(target, result.id) });
    expect(await verifyBackup(join(target, result.id))).toEqual({ ok: true, problems: [] });
    // A second run over a good copy is a no-op.
    expect((await mirrorBackup({ dir: result.dir, target, home, keep: 30 })).status).toBe(
      "mirrored",
    );

    const missing = await mirrorBackup({
      dir: result.dir,
      target: join(base, "unplugged"),
      home,
      keep: 30,
    });
    expect(missing).toMatchObject({ status: "failed" });
    expect((missing as { reason: string }).reason).toContain("does not exist");
    expect(existsSync(join(base, "unplugged"))).toBe(false);
    const inside = await mirrorBackup({
      dir: result.dir,
      target: join(home, "runs"),
      home,
      keep: 30,
    });
    expect((inside as { reason: string }).reason).toContain("inside the factory data folder");
    expect(await verifyBackup(result.dir)).toEqual({ ok: true, problems: [] });
  });
});

describe("bundle and restore (G2, B3)", () => {
  it("every branch and tag come back with the same shas", async () => {
    const repo = makeRepo(base, "src");
    sh(repo, "checkout", "-q", "-b", "factory/T-0001");
    writeIn(repo, "a.txt", "a\n");
    sh(repo, "add", "-A");
    sh(repo, "commit", "-q", "-m", "feat: a");
    sh(repo, "checkout", "-q", "main");
    sh(repo, "tag", "-a", "v1", "-m", "v1");
    sh(repo, "tag", "light");
    const p = project("src", repo);
    const file = join(base, "out", "src.bundle");
    const result = await host.bundle(p, file);
    expect(result).toMatchObject({ refs: 4, defaultBranch: "main", dirty: false });
    expect(result.headSha).toBe(sh(repo, "rev-parse", "main"));

    const restored = join(base, "restored");
    await host.restoreBundle(file, restored, "main");
    const refs = (cwd: string) =>
      sh(cwd, "for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/tags");
    expect(refs(restored)).toBe(refs(repo));
    expect(sh(restored, "branch", "--show-current")).toBe("main");
    expect(sh(restored, "status", "--porcelain")).toBe("");
    expect(readFileSync(join(restored, "README.md"), "utf8").replaceAll("\r\n", "\n")).toBe(
      "# Demo\n",
    );
  });

  it("an empty repository gives no bundle", async () => {
    const repo = makeRepo(base, "empty", true);
    const file = join(base, "out", "empty.bundle");
    expect(await host.bundle(project("empty", repo), file)).toEqual({
      refs: 0,
      headSha: "",
      dirty: false,
    });
    expect(existsSync(file)).toBe(false);
  });

  it("restores into an empty folder, points projects at the copies, and ends leases and runners", async () => {
    const { projects, repo } = await seed();
    const db = new DatabaseSync(dbPath);
    db.prepare(
      "INSERT INTO runners (runner_id, tenant_id, host, pid, build, slots, started_at, heartbeat_at) VALUES ('r1', 'local', 'pc', 1, 'b', 3, 'x', 'x')",
    ).run();
    db.close();
    const result = await backup(projects.filter((p) => p.projectId === "demo"));

    const into = join(base, "restored-home");
    const restored = await restoreBackup({
      dir: result.dir,
      into,
      keepLocations: false,
      restorer: host,
      forbidden: [home],
    });
    expect(restored.runFiles).toBe(3);
    expect(restored.leasesEnded).toBe(1);
    expect(restored.runnersEnded).toBe(1);
    expect(existsSync(join(into, "runs", "T-0001", "run.json"))).toBe(true);
    const demoCopy = join(into, "projects", "demo");
    expect(sh(demoCopy, "rev-parse", "main")).toBe(sh(repo, "rev-parse", "main"));
    expect(sh(demoCopy, "rev-parse", "factory/T-0001-health")).toBe(sh(repo, "rev-parse", "main"));

    const registry = new SqliteProjectRegistry({ path: join(into, "factory.db") });
    const store = new SqliteTaskStore({ path: join(into, "factory.db") });
    try {
      expect((await registry.get({ tenantId: "local", projectId: "demo" }))?.location).toBe(
        demoCopy,
      );
      expect(await store.liveLeases("local")).toEqual([]);
      expect((await store.list("local")).length).toBe(3);
    } finally {
      await registry.close();
      await store.close();
    }
    // The live data is untouched.
    const live = new SqliteTaskStore({ path: dbPath });
    try {
      expect((await live.liveLeases("local")).length).toBe(1);
    } finally {
      await live.close();
    }
  });

  it("--keep-locations keeps the original paths", async () => {
    const { projects, repo } = await seed();
    const result = await backup(projects.filter((p) => p.projectId === "demo"));
    const into = join(base, "kept");
    await restoreBackup({ dir: result.dir, into, keepLocations: true, restorer: host });
    const registry = new SqliteProjectRegistry({ path: join(into, "factory.db") });
    try {
      expect((await registry.get({ tenantId: "local", projectId: "demo" }))?.location).toBe(repo);
    } finally {
      await registry.close();
    }
  });

  it("refuses a folder that is not empty, the live data folder, and a damaged backup", async () => {
    const { projects } = await seed();
    const result = await backup(projects.filter((p) => p.projectId === "demo"));
    const busy = join(base, "busy");
    writeIn(busy, "x.txt", "x");
    const attempt = (into: string, dir = result.dir) =>
      restoreBackup({ dir, into, keepLocations: false, restorer: host, forbidden: [home] });
    await expect(attempt(busy)).rejects.toBeInstanceOf(RestoreRefusedError);
    await expect(attempt(home)).rejects.toThrow("never goes in place");
    await expect(attempt(join(result.dir, "inner"))).rejects.toThrow("never goes in place");
    writeFileSync(join(result.dir, "runs", "T-0002", "task.json"), "tampered");
    await expect(attempt(join(base, "fresh"))).rejects.toThrow("failed verification");
    expect(existsSync(join(base, "fresh"))).toBe(false);
    expect(readdirSync(busy)).toEqual(["x.txt"]);
  });
});

describe("product hooks are off for bundle (G4)", () => {
  it("bundle and restore run no product hook", async () => {
    const repo = makeRepo(base, "hooked");
    const marker = join(base, "hook-ran.txt");
    const hooks = join(repo, ".githooks");
    mkdirSync(hooks, { recursive: true });
    const target = marker.replaceAll("\\", "/");
    for (const name of ["post-checkout", "reference-transaction", "pre-auto-gc", "post-rewrite"]) {
      writeFileSync(join(hooks, name), `#!/bin/sh\necho ${name} >> "${target}"\n`, { mode: 0o755 });
    }
    sh(repo, "config", "core.hooksPath", ".githooks");
    // Control: plain git runs them here.
    sh(repo, "branch", "control");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const file = join(base, "out", "hooked.bundle");
    await host.bundle(project("hooked", repo), file);
    expect(existsSync(marker)).toBe(false);
    await host.restoreBundle(file, join(base, "hooked-copy"), "main");
    expect(existsSync(marker)).toBe(false);
  });
});

// B2 (design 13): a snapshot while two other processes write. Needs the built package.
const storeModule = fileURLToPath(new URL("../dist/sqlite/sqlite-task-store.js", import.meta.url));
const built = existsSync(storeModule);

/** Creates tasks and moves each through states until the stop file exists. */
const WRITER = `
const { existsSync, writeFileSync } = await import("node:fs");
const { SqliteTaskStore } = await import(process.env.STORE_MODULE);
const store = new SqliteTaskStore({ path: process.env.DB_PATH });
const task = JSON.parse(process.env.NEW_TASK);
const path = ["queued", "analyzing", "plan_ready", "building", "verifying", "reviewing", "approving"];
let writes = 0;
const errors = [];
while (!existsSync(process.env.STOP_FILE) && errors.length < 5) {
  try {
    const { task: t } = await store.create(task);
    writes++;
    if (writes === 1) writeFileSync(process.env.READY_FILE, "ready");
    for (let i = 1; i < path.length; i++) {
      await store.transition("local", t.id, path[i - 1], path[i]);
      writes++;
    }
    // A real writer pauses between tasks; without it the other process can starve on the lock.
    await new Promise((resolve) => setTimeout(resolve, 2));
  } catch (error) {
    errors.push(String(error && error.message ? error.message : error));
  }
}
await store.close();
process.stdout.write(JSON.stringify({ writes, errors }));
`;

type WriterReport = { writes: number; errors: string[] };

function startWriter(stopFile: string, readyFile: string): Promise<WriterReport> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--input-type=module", "-e", WRITER],
      {
        env: {
          ...process.env,
          STORE_MODULE: pathToFileURL(storeModule).href,
          DB_PATH: dbPath,
          STOP_FILE: stopFile,
          READY_FILE: readyFile,
          NEW_TASK: JSON.stringify(NEW_TASK),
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
        reject(new Error(`writer exited with ${code}: ${err}`));
        return;
      }
      try {
        resolve(JSON.parse(out) as WriterReport);
      } catch {
        reject(new Error(`writer printed no report: ${out} ${err}`));
      }
    });
  });
}

/** Every task's state equals the last event's state, and its events form one chain. */
function consistent(path: string): { tasks: number; problems: string[] } {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const tasks = db.prepare("SELECT id, state FROM tasks").all() as {
      id: string;
      state: string;
    }[];
    const problems: string[] = [];
    const events = db.prepare(
      "SELECT from_state, to_state FROM task_events WHERE tenant_id = 'local' AND task_id = ? ORDER BY seq",
    );
    for (const t of tasks) {
      const chain = events.all(t.id) as { from_state: string | null; to_state: string }[];
      if (chain.length === 0 || chain[chain.length - 1]?.to_state !== t.state) {
        problems.push(`${t.id}: state ${t.state} does not match its events`);
      }
      for (let i = 1; i < chain.length; i++) {
        if (chain[i]?.from_state !== chain[i - 1]?.to_state) problems.push(`${t.id}: broken chain`);
      }
    }
    return { tasks: tasks.length, problems };
  } finally {
    db.close();
  }
}

it.skipIf(!process.env.CI)("has the built adapters in CI, so the B2 test never skips", () => {
  expect(built).toBe(true);
});

describe.skipIf(!built)("backup while two processes write (B2)", () => {
  it("every snapshot is consistent and passes the integrity check", {
    timeout: 120_000,
  }, async () => {
    const store = new SqliteTaskStore({ path: dbPath });
    await store.close();
    const stopFile = join(base, "stop");
    const ready = [join(base, "ready-1"), join(base, "ready-2")];
    const writers = ready.map((file) => startWriter(stopFile, file));
    try {
      // Wait until both are writing.
      const deadline = Date.now() + 60_000;
      while (!ready.every((f) => existsSync(f)) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(ready.every((f) => existsSync(f))).toBe(true);
      const sizes: number[] = [];
      for (let i = 0; i < 8; i++) {
        const copy = join(base, `snap-${i}.db`);
        snapshotTo(dbPath, copy);
        expect(integrityCheck(copy).ok).toBe(true);
        const check = consistent(copy);
        expect(check.problems).toEqual([]);
        sizes.push(check.tasks);
        await new Promise((r) => setTimeout(r, 100));
      }
      // The writers kept going between snapshots.
      expect(sizes[sizes.length - 1]).toBeGreaterThan(sizes[0] as number);
    } finally {
      writeFileSync(stopFile, "stop");
    }
    const reports = await Promise.all(writers);
    for (const report of reports) {
      expect(report.errors).toEqual([]);
      expect(report.writes).toBeGreaterThan(0);
    }
    expect(consistent(dbPath).problems).toEqual([]);
  });
});

describe("learned/ in backups (milestone 5 Q9)", () => {
  it("backs up, verifies, and restores the learned folder", async () => {
    const { projects } = await seed();
    const learnedDir = join(home, "learned");
    writeIn(learnedDir, "brain/lessons/2026-12-07-T-0001-x.md", "# Learned\n");
    writeIn(learnedDir, "removed/lessons/old.md", "# Old\n");
    const result = await createBackup({
      backupsDir,
      dbPath,
      runsDir,
      learnedDir,
      tenantId: "local",
      build: "0.0.0+test",
      trigger: "manual",
      projects: projects.filter((p) => p.projectId === "demo"),
      host,
      liveTasks: [],
    });
    expect(result.manifest.learned).toMatchObject({ files: 2 });
    expect(
      readFileSync(
        join(result.dir, "learned", "brain", "lessons", "2026-12-07-T-0001-x.md"),
        "utf8",
      ),
    ).toBe("# Learned\n");
    expect(await verifyBackup(result.dir)).toEqual({ ok: true, problems: [] });
    writeFileSync(join(result.dir, "learned", "removed", "lessons", "old.md"), "# Tampered\n");
    expect((await verifyBackup(result.dir)).ok).toBe(false);
    writeFileSync(join(result.dir, "learned", "removed", "lessons", "old.md"), "# Old\n");

    const into = join(base, "restored-learned");
    const restored = await restoreBackup({
      dir: result.dir,
      into,
      keepLocations: true,
      restorer: host,
      forbidden: [home],
    });
    expect(restored.learnedFiles).toBe(2);
    expect(restored.runFiles).toBe(3);
    expect(
      readFileSync(join(into, "learned", "brain", "lessons", "2026-12-07-T-0001-x.md"), "utf8"),
    ).toBe("# Learned\n");
  });

  it("records no learned block when the folder does not exist", async () => {
    const { projects } = await seed();
    const result = await createBackup({
      backupsDir,
      dbPath,
      runsDir,
      learnedDir: join(home, "learned"),
      tenantId: "local",
      build: "0.0.0+test",
      trigger: "manual",
      projects: projects.filter((p) => p.projectId === "demo"),
      host,
      liveTasks: [],
    });
    expect(result.manifest.learned).toBeUndefined();
  });
});
