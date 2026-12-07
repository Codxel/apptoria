import { createHash, randomBytes } from "node:crypto";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ArtifactEntry, Audience, RunLog, TaskRef } from "@apptoria/core";
import { beforeBoot, isAlive } from "../process/pid.js";

export type FsRunLogOptions = {
  /** `<APPTORIA_HOME>/runs`. */
  runsDir: string;
  /** Clock, injectable for tests. */
  now?: () => Date;
};

const MANIFEST = "manifest.jsonl";
const LOCK = ".lock";
const TASK_FOLDER = /^[A-Za-z0-9._-]+$/;

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

type LockHolder = { pid: number; createdAt?: string };

/**
 * Reads a lock file: `{"pid":1234,"createdAt":"..."}`, or a bare pid from older builds.
 * Undefined when the content is neither (for example a file created but not written yet).
 */
export function parseLockHolder(text: string): LockHolder | undefined {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) return { pid: Number.parseInt(trimmed, 10) };
  try {
    const value = JSON.parse(trimmed) as unknown;
    if (typeof value !== "object" || value === null) return undefined;
    const { pid, createdAt } = value as { pid?: unknown; createdAt?: unknown };
    if (typeof pid !== "number" || !Number.isInteger(pid)) return undefined;
    return typeof createdAt === "string" ? { pid, createdAt } : { pid };
  } catch {
    return undefined;
  }
}

/**
 * A lock is held while its process is alive and the lock was created after the last boot. The
 * boot-time rule keeps a pid reused after a reboot from holding a task forever.
 */
function lockIsHeld(holder: LockHolder): boolean {
  if (holder.createdAt !== undefined && beforeBoot(holder.createdAt)) return false;
  return isAlive(holder.pid);
}

/**
 * `RunLog` on local files: `<runsDir>/<taskId>/<path>`. One folder per task in phase 1; the
 * tenant is recorded inside every JSON document. Writes are atomic (temp file plus rename) and
 * each `writeJson`/`writeText` appends an `ArtifactEntry` to `manifest.jsonl`.
 */
export class FsRunLog implements RunLog {
  private readonly runsDir: string;
  private readonly now: () => Date;

  constructor(options: FsRunLogOptions) {
    this.runsDir = resolve(options.runsDir);
    this.now = options.now ?? (() => new Date());
  }

  /** Absolute folder of one task run. */
  runDir(ref: TaskRef): string {
    if (!TASK_FOLDER.test(ref.taskId) || ref.taskId === "." || ref.taskId === "..") {
      throw new Error(`Invalid task id for a run folder: ${JSON.stringify(ref.taskId)}`);
    }
    return join(this.runsDir, ref.taskId);
  }

  /** Resolves a run-relative path, rejecting anything that escapes the run folder. */
  private resolvePath(ref: TaskRef, path: string): { abs: string; rel: string } {
    const root = this.runDir(ref);
    if (path.length === 0 || isAbsolute(path) || /^[A-Za-z]:/.test(path)) {
      throw new Error(`Run log path must be relative: ${JSON.stringify(path)}`);
    }
    const abs = resolve(root, path);
    const rel = relative(root, abs);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`Run log path escapes the run folder: ${JSON.stringify(path)}`);
    }
    return { abs, rel: rel.split(sep).join("/") };
  }

  private resolveWritable(ref: TaskRef, path: string): { abs: string; rel: string } {
    const target = this.resolvePath(ref, path);
    if (target.rel === MANIFEST || target.rel === LOCK) {
      throw new Error(`${target.rel} is managed by the run log`);
    }
    return target;
  }

  private async writeAtomic(abs: string, data: Buffer): Promise<void> {
    await mkdir(dirname(abs), { recursive: true });
    const tmp = `${abs}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, data, { flag: "wx" });
      await rename(tmp, abs);
    } catch (error) {
      await rm(tmp, { force: true });
      throw error;
    }
  }

  private async write(ref: TaskRef, path: string, data: Buffer, audience: Audience) {
    const target = this.resolveWritable(ref, path);
    await this.writeAtomic(target.abs, data);
    const entry: ArtifactEntry = {
      path: target.rel,
      audience,
      sha256: createHash("sha256").update(data).digest("hex"),
      bytes: data.byteLength,
      createdAt: this.now().toISOString(),
    };
    await appendFile(join(this.runDir(ref), MANIFEST), `${JSON.stringify(entry)}\n`, "utf8");
  }

  async writeJson(ref: TaskRef, path: string, value: unknown, audience: Audience): Promise<void> {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    await this.write(ref, path, Buffer.from(text, "utf8"), audience);
  }

  async writeText(ref: TaskRef, path: string, text: string, audience: Audience): Promise<void> {
    await this.write(ref, path, Buffer.from(text, "utf8"), audience);
  }

  async writeBytes(
    ref: TaskRef,
    path: string,
    bytes: Uint8Array,
    audience: Audience,
  ): Promise<void> {
    await this.write(ref, path, Buffer.from(bytes), audience);
  }

  /**
   * The absolute folder `<runDir>/<prefix>`, created if missing, so an agent can be given it as
   * a read root. An empty prefix is the run folder itself.
   */
  async localDir(ref: TaskRef, prefix: string): Promise<string | undefined> {
    const normalized = prefix.replaceAll("\\", "/").replace(/\/+$/, "");
    const abs = normalized.length === 0 ? this.runDir(ref) : this.resolvePath(ref, normalized).abs;
    await mkdir(abs, { recursive: true });
    return abs;
  }

  async readText(ref: TaskRef, path: string): Promise<string | undefined> {
    const { abs } = this.resolvePath(ref, path);
    try {
      return await readFile(abs, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") return undefined;
      throw error;
    }
  }

  async readJson(ref: TaskRef, path: string): Promise<unknown | undefined> {
    const text = await this.readText(ref, path);
    return text === undefined ? undefined : (JSON.parse(text) as unknown);
  }

  async appendLine(ref: TaskRef, path: string, line: string): Promise<void> {
    if (line.includes("\n")) throw new Error("appendLine takes a single line");
    const { abs } = this.resolveWritable(ref, path);
    await mkdir(dirname(abs), { recursive: true });
    await appendFile(abs, `${line}\n`, "utf8");
  }

  /**
   * Paths relative to the run folder (forward slashes, sorted) that start with `prefix`.
   * Temporary files and the lock file are left out. An empty prefix lists the whole run.
   */
  async list(ref: TaskRef, prefix: string): Promise<string[]> {
    const root = this.runDir(ref);
    const normalized = prefix.replaceAll("\\", "/");
    if (normalized.length > 0) this.resolvePath(ref, normalized);
    const slash = normalized.lastIndexOf("/");
    const startRel = slash >= 0 ? normalized.slice(0, slash) : "";
    const out: string[] = [];
    const walk = async (dirRel: string): Promise<void> => {
      let entries: import("node:fs").Dirent[];
      try {
        entries = await readdir(dirRel ? join(root, dirRel) : root, { withFileTypes: true });
      } catch (error) {
        if (errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR") return;
        throw error;
      }
      for (const entry of entries) {
        const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(rel);
        } else if (entry.isFile()) {
          if (rel === LOCK || rel.endsWith(".tmp")) continue;
          if (rel.startsWith(normalized)) out.push(rel);
        }
      }
    };
    await walk(startRel);
    return out.sort();
  }

  async acquireLock(ref: TaskRef): Promise<{ release(): Promise<void> } | undefined> {
    const root = this.runDir(ref);
    await mkdir(root, { recursive: true });
    const lockPath = join(root, LOCK);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        // The real clock, not the injectable one: the creation time is compared with the boot time.
        const content = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
        await writeFile(lockPath, content, { flag: "wx" });
        let released = false;
        return {
          release: async () => {
            if (released) return;
            released = true;
            await rm(lockPath, { force: true });
          },
        };
      } catch (error) {
        if (errorCode(error) !== "EEXIST") throw error;
      }
      let holder: LockHolder | undefined;
      try {
        holder = parseLockHolder(await readFile(lockPath, "utf8"));
      } catch (error) {
        if (errorCode(error) === "ENOENT") continue;
        throw error;
      }
      if (holder === undefined) {
        // Another process may have just created the file and not written its pid yet.
        const age = Date.now() - (await stat(lockPath).catch(() => ({ mtimeMs: 0 }))).mtimeMs;
        if (age < 10_000) return undefined;
      } else if (lockIsHeld(holder)) {
        return undefined;
      }
      // Stale lock: its process is gone, or it was created before this boot.
      await rm(lockPath, { force: true });
    }
    return undefined;
  }
}
