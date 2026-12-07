import { readFile, rm, stat, writeFile } from "node:fs/promises";
import { beforeBoot, isAlive } from "../process/pid.js";

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

export type LockHolder = { pid: number; createdAt?: string };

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
 * boot-time rule keeps a pid reused after a reboot from holding a lock forever.
 */
export function lockIsHeld(holder: LockHolder): boolean {
  if (holder.createdAt !== undefined && beforeBoot(holder.createdAt)) return false;
  return isAlive(holder.pid);
}

export type PidLock = { release(): Promise<void> };

/**
 * Takes the lock file at `path` (its folder must exist), or returns undefined when a live
 * process holds it. The file holds this process's pid and creation time; a lock whose process
 * is gone, or that was created before the last boot, is stale and taken over. Shared by the task
 * lock of the run log and the backup lock (design section 2).
 */
export async function acquirePidLock(path: string): Promise<PidLock | undefined> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      // The real clock: the creation time is compared with the boot time.
      const content = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });
      await writeFile(path, content, { flag: "wx" });
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          await rm(path, { force: true });
        },
      };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
    }
    let holder: LockHolder | undefined;
    try {
      holder = parseLockHolder(await readFile(path, "utf8"));
    } catch (error) {
      if (errorCode(error) === "ENOENT") continue;
      throw error;
    }
    if (holder === undefined) {
      // Another process may have just created the file and not written its pid yet.
      const age = Date.now() - (await stat(path).catch(() => ({ mtimeMs: 0 }))).mtimeMs;
      if (age < 10_000) return undefined;
    } else if (lockIsHeld(holder)) {
      return undefined;
    }
    // Stale lock: its process is gone, or it was created before this boot.
    await rm(path, { force: true });
  }
  return undefined;
}
