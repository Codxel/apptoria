import { copyFileSync, existsSync, renameSync, rmSync, statSync, truncateSync } from "node:fs";
import { open, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

/** A log over this size is rotated (design 5.7). */
export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
/** Rotated files kept: `<log>.1` (newest) to `<log>.3`. */
export const LOG_KEEP = 3;

/**
 * Rotates `path` when it is larger than `maxBytes`: `<path>.2` becomes `<path>.3` and so on,
 * `path` becomes `<path>.1`, and files past `keep` are deleted. Returns whether it rotated.
 */
export function rotateIfLarge(path: string, maxBytes = LOG_ROTATE_BYTES, keep = LOG_KEEP): boolean {
  if (!existsSync(path) || statSync(path).size <= maxBytes) return false;
  rmSync(`${path}.${keep}`, { force: true });
  for (let n = keep - 1; n >= 1; n--) {
    if (existsSync(`${path}.${n}`)) renameSync(`${path}.${n}`, `${path}.${n + 1}`);
  }
  renameSync(path, `${path}.1`);
  return true;
}

/**
 * Rotates a log that a running process still appends to (the daemon's own `runner.log`): the
 * rotated files shift as in `rotateIfLarge`, then `path` is copied to `<path>.1` and truncated in
 * place, so the writer's append handle keeps writing to `path` on every platform. A line written
 * between the copy and the truncation can be lost. Returns whether it rotated.
 */
export function rotateInPlace(path: string, maxBytes = LOG_ROTATE_BYTES, keep = LOG_KEEP): boolean {
  if (!existsSync(path) || statSync(path).size <= maxBytes) return false;
  rmSync(`${path}.${keep}`, { force: true });
  for (let n = keep - 1; n >= 1; n--) {
    if (existsSync(`${path}.${n}`)) renameSync(`${path}.${n}`, `${path}.${n + 1}`);
  }
  copyFileSync(path, `${path}.1`);
  truncateSync(path, 0);
  return true;
}

/** Task logs of finished tasks older than this are deleted (design 5.8). */
export const TASK_LOG_MAX_AGE_MS = 30 * 24 * 3600_000;

const TASK_LOG_NAME = /^(T-\d+)\.log$/;

/**
 * Deletes the task logs (`T-NNNN.log`) in `dir` that were last written more than `maxAgeMs`
 * before `now` and whose task `isFinished` says is done or cancelled. Returns the deleted ids.
 */
export async function pruneTaskLogs(
  dir: string,
  isFinished: (taskId: string) => Promise<boolean>,
  options: { now: Date; maxAgeMs?: number },
): Promise<string[]> {
  const maxAgeMs = options.maxAgeMs ?? TASK_LOG_MAX_AGE_MS;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const deleted: string[] = [];
  for (const name of names.sort()) {
    const taskId = TASK_LOG_NAME.exec(name)?.[1];
    if (!taskId) continue;
    const file = join(dir, name);
    const info = await stat(file).catch(() => undefined);
    if (!info?.isFile() || options.now.getTime() - info.mtimeMs <= maxAgeMs) continue;
    if (!(await isFinished(taskId))) continue;
    await rm(file, { force: true });
    deleted.push(taskId);
  }
  return deleted;
}

/** How much of the end of a file `tailLines` reads at most. */
const TAIL_BYTES = 256 * 1024;

/** The last `count` lines of a text file; empty when it does not exist. */
export async function tailLines(path: string, count: number): Promise<string[]> {
  if (count <= 0) return [];
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(path, "r");
  } catch {
    return [];
  }
  try {
    const { size } = await handle.stat();
    const length = Math.min(size, TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    await handle.read(buffer, 0, length, size - length);
    const lines = buffer.toString("utf8").split(/\r?\n/);
    if (length < size) lines.shift();
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines.slice(-count);
  } finally {
    await handle.close();
  }
}

/** The last non-empty line of a text file, trimmed. */
export async function lastLine(path: string): Promise<string | undefined> {
  const lines = await tailLines(path, 20);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]?.trim();
    if (line) return line;
  }
  return undefined;
}

/**
 * Calls `onText` with what is appended to `path` from now on, until `signal` aborts. Polls, so
 * it works the same on every platform; a rotated or truncated file is read from its start.
 */
export async function follow(
  path: string,
  onText: (text: string) => void,
  options: { signal: AbortSignal; intervalMs?: number },
): Promise<void> {
  const interval = options.intervalMs ?? 500;
  let offset = (await stat(path).catch(() => undefined))?.size ?? 0;
  while (!options.signal.aborted) {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, interval);
      options.signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
    const size = (await stat(path).catch(() => undefined))?.size;
    if (size === undefined) continue;
    if (size < offset) offset = 0;
    if (size === offset) continue;
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(size - offset);
      await handle.read(buffer, 0, buffer.length, offset);
      offset = size;
      onText(buffer.toString("utf8"));
    } finally {
      await handle.close();
    }
  }
}
