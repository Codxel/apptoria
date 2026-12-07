import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  BACKUP_ID,
  type BackupFileEntry,
  BackupFileEntrySchema,
  type BackupManifest,
  BackupManifestSchema,
  type BackupProject,
  type Project,
  type ProjectHost,
} from "@apptoria/core";
import { FsRunLog } from "../fs/fs-run-log.js";
import { acquirePidLock, type PidLock } from "../fs/pid-lock.js";
import { integrityCheck, openDatabase, snapshotTo } from "../sqlite/open.js";

/** What a backup never holds, on purpose (design 9), as recorded in the manifest. */
export const BACKUP_EXCLUDED: readonly string[] = [
  ".env (secrets; recreate it from .env.example)",
  "worktrees/ (rebuilt from the task branches)",
  "claude/",
  "tmp/",
  "browsers/",
  "backups/",
  "uncommitted changes in product repositories",
];

const MANIFEST = "manifest.json";
const FILES = "files.jsonl";
const DB_FILE = "factory.db";
const PARTIAL = ".partial";
const LOCK = ".lock";
const DAY_MS = 24 * 3600_000;

/** A `.partial` folder older than this is from a backup that did not finish (design 9). */
export const PARTIAL_MAX_AGE_MS = DAY_MS;

/** Default retention (design 3.3). */
export const BACKUP_DEFAULTS = { keep: 7, keepOffMachine: 30, intervalHours: 24 } as const;

/** Thrown when another backup holds `backups/.lock`. */
export class BackupLockedError extends Error {
  constructor() {
    super("Another backup is running. Try again when it has finished.");
    this.name = "BackupLockedError";
  }
}

export type CreateBackupInput = {
  /** `<home>/backups`. */
  backupsDir: string;
  dbPath: string;
  runsDir: string;
  /** `<home>/learned` (milestone 5 design 7.6). Copied as `learned/` when it exists. */
  learnedDir?: string;
  tenantId: string;
  build: string;
  trigger: "manual" | "daily";
  projects: Project[];
  host: Pick<ProjectHost, "bundle">;
  /** Tasks with a live lease at the start of the backup. */
  liveTasks: string[];
  now?: () => Date;
};

export type BackupEntry = {
  id: string;
  dir: string;
  /** Undefined when the manifest is missing or does not parse. */
  manifest?: BackupManifest;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/** `YYYYMMDD-HHMMSSZ` in UTC. */
export function backupIdFor(date: Date): string {
  const iso = date.toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}-${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

/** The SHA-256 and size of a file, streamed. */
export async function hashFile(path: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { bytes, sha256: hash.digest("hex") };
}

function toPosix(rel: string): string {
  return rel.split("\\").join("/");
}

function fromPosix(root: string, rel: string): string {
  return join(root, ...rel.split("/"));
}

/** True when `child` is `parent` or inside it. */
export function isInside(child: string, parent: string): boolean {
  const norm = (p: string) =>
    process.platform === "win32" ? resolve(p).toLowerCase() : resolve(p);
  const rel = relative(norm(parent), norm(child));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Copies `from` to `to` recursively, skipping lock files and `*.tmp`, and returns one entry per
 * file copied with its hash (taken from the copy). Paths are prefixed with `prefix`.
 */
async function copyTree(from: string, to: string, prefix: string): Promise<BackupFileEntry[]> {
  const out: BackupFileEntry[] = [];
  const walk = async (rel: string): Promise<void> => {
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(join(from, rel), { withFileTypes: true });
    } catch (error) {
      // A folder removed while the backup runs (a task finishing) is skipped.
      if (errorCode(error) === "ENOENT" && rel !== "") return;
      throw error;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const entry of entries) {
      const childRel = rel === "" ? entry.name : join(rel, entry.name);
      if (entry.isDirectory()) {
        await walk(childRel);
      } else if (entry.isFile()) {
        if (entry.name === LOCK || entry.name.endsWith(".tmp")) continue;
        const target = join(to, childRel);
        await mkdir(dirname(target), { recursive: true });
        try {
          await copyFile(join(from, childRel), target);
        } catch (error) {
          if (errorCode(error) === "ENOENT") continue;
          throw error;
        }
        out.push({ path: `${prefix}${toPosix(childRel)}`, ...(await hashFile(target)) });
      }
    }
  };
  await walk("");
  return out;
}

function sha256Of(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function linesOf(entries: BackupFileEntry[]): string {
  return entries.map((e) => `${JSON.stringify(e)}\n`).join("");
}

async function nextFreeId(backupsDir: string, base: string): Promise<string> {
  for (let n = 1; ; n++) {
    const id = n === 1 ? base : `${base}-${n}`;
    if (!existsSync(join(backupsDir, id)) && !existsSync(join(backupsDir, `${id}${PARTIAL}`))) {
      return id;
    }
  }
}

/** Takes `backups/.lock`, or throws `BackupLockedError`. */
export async function lockBackups(backupsDir: string): Promise<PidLock> {
  await mkdir(backupsDir, { recursive: true });
  const lock = await acquirePidLock(join(backupsDir, LOCK));
  if (!lock) throw new BackupLockedError();
  return lock;
}

/**
 * Takes one backup into `<backupsDir>/<id>/` (design 9), written as `<id>.partial` and renamed
 * when finished: the database by `VACUUM INTO` plus an integrity check, `runs/` with a hash per
 * file, `learned/` when it exists (milestone 5), one git bundle per registered product, `files.jsonl`, and `manifest.json`. A product that
 * could not be bundled makes the backup `partial`; a database that cannot be copied throws. The
 * caller holds the backup lock.
 */
export async function createBackup(
  input: CreateBackupInput,
): Promise<BackupEntry & { manifest: BackupManifest }> {
  const now = input.now ?? (() => new Date());
  const startedAt = now();
  await mkdir(input.backupsDir, { recursive: true });
  const id = await nextFreeId(input.backupsDir, backupIdFor(startedAt));
  const work = join(input.backupsDir, `${id}${PARTIAL}`);
  await mkdir(work, { recursive: true });
  const problems: string[] = [];

  // 1. The database: a consistent snapshot while others write.
  if (!existsSync(input.dbPath))
    throw new Error(`The factory database ${input.dbPath} does not exist`);
  const dbCopy = join(work, DB_FILE);
  snapshotTo(input.dbPath, dbCopy);
  const check = integrityCheck(dbCopy);
  if (!check.ok) throw new Error(`The database copy failed its integrity check: ${check.detail}`);
  const dbEntry: BackupFileEntry = { path: DB_FILE, ...(await hashFile(dbCopy)) };

  // 2. The run folders.
  const runEntries = existsSync(input.runsDir)
    ? await copyTree(input.runsDir, join(work, "runs"), "runs/")
    : [];

  // 2b. Factory-scope entries the factory learned (milestone 5).
  const learnedEntries =
    input.learnedDir !== undefined && existsSync(input.learnedDir)
      ? await copyTree(input.learnedDir, join(work, "learned"), "learned/")
      : [];

  // 3. One bundle per product.
  const projects: BackupProject[] = [];
  const bundleEntries: BackupFileEntry[] = [];
  for (const project of input.projects) {
    const base = { projectId: project.projectId, location: project.location };
    if (!existsSync(project.location)) {
      projects.push({ ...base, status: "missing" });
      problems.push(`Product ${project.projectId}: ${project.location} does not exist`);
      continue;
    }
    const rel = `projects/${project.projectId}.bundle`;
    try {
      const result = await input.host.bundle(project, fromPosix(work, rel));
      if (result.refs === 0) {
        projects.push({ ...base, status: "empty", dirty: result.dirty });
        continue;
      }
      const hashed = await hashFile(fromPosix(work, rel));
      bundleEntries.push({ path: rel, ...hashed });
      projects.push({
        ...base,
        status: "bundled",
        file: rel,
        ...hashed,
        refs: result.refs,
        ...(result.defaultBranch ? { defaultBranch: result.defaultBranch } : {}),
        headSha: result.headSha,
        dirty: result.dirty,
      });
    } catch (error) {
      await rm(fromPosix(work, rel), { force: true });
      projects.push({ ...base, status: "failed", error: errorMessage(error) });
      problems.push(`Product ${project.projectId}: ${errorMessage(error)}`);
    }
  }

  // 4. The file list and the manifest.
  const entries = [dbEntry, ...runEntries, ...learnedEntries, ...bundleEntries];
  await writeFile(join(work, FILES), linesOf(entries), "utf8");
  const manifest = BackupManifestSchema.parse({
    schemaVersion: 1,
    id,
    tenantId: input.tenantId,
    startedAt: startedAt.toISOString(),
    finishedAt: now().toISOString(),
    build: input.build,
    trigger: input.trigger,
    status: problems.length === 0 ? "complete" : "partial",
    database: {
      file: DB_FILE,
      bytes: dbEntry.bytes,
      sha256: dbEntry.sha256,
      schemaVersion: check.schemaVersion,
      integrity: check.detail,
    },
    runs: {
      files: runEntries.length,
      bytes: runEntries.reduce((sum, e) => sum + e.bytes, 0),
      sha256: sha256Of(linesOf(runEntries)),
    },
    ...(learnedEntries.length > 0
      ? {
          learned: {
            files: learnedEntries.length,
            bytes: learnedEntries.reduce((sum, e) => sum + e.bytes, 0),
            sha256: sha256Of(linesOf(learnedEntries)),
          },
        }
      : {}),
    projects,
    liveTasks: [...input.liveTasks].sort(),
    excluded: [...BACKUP_EXCLUDED],
    problems,
  } satisfies BackupManifest);
  await writeFile(join(work, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const dir = join(input.backupsDir, id);
  await rename(work, dir);
  return { id, dir, manifest };
}

/** Reads `manifest.json` of a backup folder, or undefined. */
export async function readManifest(dir: string): Promise<BackupManifest | undefined> {
  try {
    const parsed = BackupManifestSchema.safeParse(
      JSON.parse(await readFile(join(dir, MANIFEST), "utf8")),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function readFileList(dir: string): Promise<BackupFileEntry[]> {
  const text = await readFile(join(dir, FILES), "utf8");
  return text
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => BackupFileEntrySchema.parse(JSON.parse(l)));
}

/**
 * Checks a backup folder: the manifest parses and every file of `files.jsonl` is there with its
 * size and SHA-256. A path that leaves the folder is a problem too.
 */
export async function verifyBackup(dir: string): Promise<{ ok: boolean; problems: string[] }> {
  const problems: string[] = [];
  const manifest = await readManifest(dir);
  if (!manifest) problems.push(`${MANIFEST} is missing or does not parse`);
  let entries: BackupFileEntry[];
  try {
    entries = await readFileList(dir);
  } catch (error) {
    return { ok: false, problems: [...problems, `${FILES}: ${errorMessage(error)}`] };
  }
  if (!entries.some((e) => e.path === DB_FILE)) problems.push(`${DB_FILE} is not listed`);
  for (const entry of entries) {
    const abs = fromPosix(dir, entry.path);
    if (!isInside(abs, dir) || entry.path.split("/").includes("..")) {
      problems.push(`${entry.path}: outside the backup folder`);
      continue;
    }
    try {
      const actual = await hashFile(abs);
      if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) {
        problems.push(`${entry.path}: does not match its recorded size and hash`);
      }
    } catch {
      problems.push(`${entry.path}: missing`);
    }
  }
  return { ok: problems.length === 0, problems };
}

/** Finished backups in a folder (`<id>` with a manifest), newest first. */
export async function listBackups(root: string): Promise<BackupEntry[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch {
    return [];
  }
  const out: BackupEntry[] = [];
  for (const name of names.filter((n) => BACKUP_ID.test(n))) {
    const dir = join(root, name);
    const manifest = await readManifest(dir);
    out.push({ id: name, dir, ...(manifest ? { manifest } : {}) });
  }
  return out.sort((a, b) => compareIds(b.id, a.id));
}

/** Orders ids by time, then by the `-N` suffix. */
function compareIds(a: string, b: string): number {
  const [ta, na] = splitId(a);
  const [tb, nb] = splitId(b);
  return ta === tb ? na - nb : ta < tb ? -1 : 1;
}

function splitId(id: string): [string, number] {
  const m = /^(\d{8}-\d{6}Z)(?:-(\d+))?$/.exec(id);
  return [m?.[1] ?? id, Number(m?.[2] ?? 1)];
}

/** The newest complete backup in a folder, if any. */
export async function newestComplete(root: string): Promise<BackupEntry | undefined> {
  return (await listBackups(root)).find((b) => b.manifest?.status === "complete");
}

/**
 * Retention (design 9): keeps the newest `keep` complete backups and the partial ones newer
 * than the newest complete one (up to `keep`), never the only complete one, and deletes the
 * rest. Folders without a readable manifest are left alone. `.partial` folders older than a day
 * are deleted. Returns the names deleted. The caller holds the backup lock.
 */
export async function pruneBackups(
  root: string,
  keep: number,
  now: Date = new Date(),
): Promise<string[]> {
  const deleted: string[] = [];
  const all = await listBackups(root);
  const complete = all.filter((b) => b.manifest?.status === "complete");
  const keepComplete = new Set(complete.slice(0, Math.max(1, keep)).map((b) => b.id));
  const newestCompleteId = complete[0]?.id;
  const partial = all.filter((b) => b.manifest?.status === "partial");
  const keepPartial = new Set(
    partial
      .filter((b) => newestCompleteId === undefined || compareIds(b.id, newestCompleteId) > 0)
      .slice(0, Math.max(1, keep))
      .map((b) => b.id),
  );
  for (const b of all) {
    if (!b.manifest) continue;
    const kept = b.manifest.status === "complete" ? keepComplete : keepPartial;
    if (kept.has(b.id)) continue;
    await rm(b.dir, { recursive: true, force: true, maxRetries: 3 });
    deleted.push(b.id);
  }
  let names: string[] = [];
  try {
    names = await readdir(root);
  } catch {
    // No folder, nothing to clean.
  }
  for (const name of names) {
    if (!name.endsWith(PARTIAL) || !BACKUP_ID.test(name.slice(0, -PARTIAL.length))) continue;
    const dir = join(root, name);
    const info = await stat(dir).catch(() => undefined);
    if (!info || now.getTime() - info.mtimeMs < PARTIAL_MAX_AGE_MS) continue;
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    deleted.push(name);
  }
  return deleted;
}

export type MirrorResult =
  | { status: "mirrored"; dir: string; deleted: string[] }
  | { status: "failed"; reason: string };

/**
 * Copies a finished backup to `<target>/<id>/` (design 9), as `<id>.partial` first, checks the
 * copy against `files.jsonl`, renames it, and applies `keepOffMachine` there. The target must
 * exist (the factory does not create drive roots) and must not be inside `home`. Never throws.
 */
export async function mirrorBackup(input: {
  dir: string;
  target: string;
  home: string;
  keep: number;
  now?: Date;
}): Promise<MirrorResult> {
  const target = resolve(input.target);
  try {
    const info = await stat(target).catch(() => undefined);
    if (!info?.isDirectory()) {
      return { status: "failed", reason: `the backup target ${target} does not exist` };
    }
    if (isInside(target, input.home)) {
      return {
        status: "failed",
        reason: `the backup target ${target} is inside the factory data folder ${input.home}`,
      };
    }
    const id = input.dir.split(/[\\/]/).filter(Boolean).pop() as string;
    const work = join(target, `${id}${PARTIAL}`);
    const dest = join(target, id);
    await rm(work, { recursive: true, force: true, maxRetries: 3 });
    if (existsSync(dest)) {
      const check = await verifyBackup(dest);
      if (check.ok) {
        const deleted = await pruneBackups(target, input.keep, input.now);
        return { status: "mirrored", dir: dest, deleted };
      }
      await rm(dest, { recursive: true, force: true, maxRetries: 3 });
    }
    await copyTree(input.dir, work, "");
    const check = await verifyBackup(work);
    if (!check.ok) {
      await rm(work, { recursive: true, force: true, maxRetries: 3 });
      return {
        status: "failed",
        reason: `the copy in ${target} does not match: ${check.problems.join("; ")}`,
      };
    }
    await rename(work, dest);
    const deleted = await pruneBackups(target, input.keep, input.now);
    return { status: "mirrored", dir: dest, deleted };
  } catch (error) {
    return { status: "failed", reason: `copying to ${target} failed: ${errorMessage(error)}` };
  }
}

/** How a product repository is recreated from its bundle. */
export type BundleRestorer = {
  restoreBundle(file: string, dir: string, defaultBranch: string): Promise<void>;
};

export type RestoreResult = {
  manifest: BackupManifest;
  into: string;
  runFiles: number;
  /** Files restored under `<into>/learned` (milestone 5). */
  learnedFiles: number;
  /** Tasks whose saved worktree path was moved under `<into>/worktrees`. */
  workspacesReset: number;
  projects: { projectId: string; location: string; restored: boolean; note?: string }[];
  leasesEnded: number;
  runnersEnded: number;
};

/** Thrown for a restore the command refuses (not empty, in place, a bad backup). */
export class RestoreRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RestoreRefusedError";
  }
}

/**
 * Restores a backup folder into an empty folder (design 9, restore step 1): verifies the hashes,
 * copies `factory.db`, `runs/`, and `learned/`, recreates each bundled product under `<into>/projects/<id>`,
 * points `projects.location` at those folders (unless `keepLocations`), moves each saved worktree
 * path under `<into>/worktrees` (recreated by the workspace self-heal), and ends every live lease
 * and runner row in the restored copy. Never restores in place: `into` must be missing or empty
 * and must not be one of `forbidden` (the live data folder) or inside the backup itself.
 */
export async function restoreBackup(input: {
  dir: string;
  into: string;
  keepLocations: boolean;
  restorer: BundleRestorer;
  forbidden?: string[];
  now?: () => Date;
}): Promise<RestoreResult> {
  const now = input.now ?? (() => new Date());
  const source = resolve(input.dir);
  const into = resolve(input.into);
  const inPlace =
    isInside(into, source) ||
    (input.forbidden ?? []).some((p) => isInside(into, p) && isInside(p, into));
  if (inPlace) {
    throw new RestoreRefusedError(
      `Refusing to restore into ${into}: a restore never goes in place. Restore into a new empty folder.`,
    );
  }
  if (existsSync(into)) {
    const info = await stat(into);
    if (!info.isDirectory() || (await readdir(into)).length > 0) {
      throw new RestoreRefusedError(
        `${into} is not an empty folder. Restore into a new empty folder.`,
      );
    }
  }
  const manifest = await readManifest(source);
  if (!manifest) throw new RestoreRefusedError(`${source} is not a backup (no valid ${MANIFEST})`);
  const check = await verifyBackup(source);
  if (!check.ok) {
    throw new RestoreRefusedError(
      `Backup ${manifest.id} failed verification: ${check.problems.join("; ")}`,
    );
  }

  await mkdir(into, { recursive: true });
  const entries = await readFileList(source);
  let runFiles = 0;
  let learnedFiles = 0;
  for (const entry of entries) {
    const learned = entry.path.startsWith("learned/");
    if (entry.path !== DB_FILE && !entry.path.startsWith("runs/") && !learned) continue;
    const to = fromPosix(into, entry.path);
    await mkdir(dirname(to), { recursive: true });
    await copyFile(fromPosix(source, entry.path), to);
    if (learned) learnedFiles++;
    else if (entry.path !== DB_FILE) runFiles++;
  }

  const workspacesReset = await resetWorkspaces(into, entries);

  const projects: RestoreResult["projects"] = [];
  const locations = new Map<string, string>();
  for (const p of manifest.projects) {
    if (p.status !== "bundled" || !p.file) {
      projects.push({
        projectId: p.projectId,
        location: p.location,
        restored: false,
        note: `not in the backup (${p.status})`,
      });
      continue;
    }
    const location = join(into, "projects", p.projectId);
    await input.restorer.restoreBundle(
      fromPosix(source, p.file),
      location,
      p.defaultBranch ?? "main",
    );
    locations.set(p.projectId, location);
    projects.push({
      projectId: p.projectId,
      location: input.keepLocations ? p.location : location,
      restored: true,
    });
  }

  // The restored copy: new locations, and no live lease or runner left from the old machine.
  const at = now().toISOString();
  const db = openDatabase(join(into, DB_FILE));
  let leasesEnded = 0;
  let runnersEnded = 0;
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!input.keepLocations) {
        const update = db.prepare(
          "UPDATE projects SET location = ? WHERE tenant_id = ? AND project_id = ?",
        );
        for (const [projectId, location] of locations) {
          update.run(location, manifest.tenantId, projectId);
        }
      }
      leasesEnded = Number(
        db
          .prepare(
            "UPDATE task_leases SET released_at = ?, outcome = 'stopped', outcome_note = 'restored from a backup' WHERE released_at IS NULL",
          )
          .run(at).changes,
      );
      runnersEnded = Number(
        db
          .prepare(
            "UPDATE runners SET stopped_at = ?, stop_reason = 'restored from a backup' WHERE stopped_at IS NULL",
          )
          .run(at).changes,
      );
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
  return {
    manifest,
    into,
    runFiles,
    learnedFiles,
    workspacesReset,
    projects,
    leasesEnded,
    runnersEnded,
  };
}

/**
 * Points the saved worktree of every restored task at `<into>/worktrees/<tenant>/<project>/<task>`,
 * a folder that does not exist yet, so the workspace self-heal recreates it from the task branch
 * of the restored product on the next run. Without this, a restore on the same machine would
 * keep paths into the live installation's worktrees, and a resumed task would build there.
 */
async function resetWorkspaces(into: string, entries: BackupFileEntry[]): Promise<number> {
  const runLog = new FsRunLog({ runsDir: join(into, "runs") });
  let reset = 0;
  for (const entry of entries) {
    const m = /^runs\/([A-Za-z0-9._-]+)\/run\.json$/.exec(entry.path);
    if (!m) continue;
    const taskId = m[1] as string;
    let state: Record<string, unknown>;
    try {
      state = JSON.parse(await readFile(fromPosix(into, entry.path), "utf8")) as Record<
        string,
        unknown
      >;
    } catch {
      continue;
    }
    const ws = state.workspace as { path?: unknown } | undefined;
    const { tenantId, projectId } = state;
    if (
      typeof ws?.path !== "string" ||
      typeof tenantId !== "string" ||
      typeof projectId !== "string"
    ) {
      continue;
    }
    const path = join(into, "worktrees", tenantId, projectId, taskId);
    await runLog.writeJson(
      { tenantId, taskId },
      "run.json",
      { ...state, workspace: { ...ws, path } },
      "internal",
    );
    reset++;
  }
  return reset;
}

/** For tests and `--list`: the total size of a backup's listed files. */
export async function backupSize(dir: string): Promise<number> {
  try {
    return (await readFileList(dir)).reduce((sum, e) => sum + e.bytes, 0);
  } catch {
    return 0;
  }
}
