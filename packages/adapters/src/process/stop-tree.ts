import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { killTree } from "./local-command-runner.js";

/** Parses `ps -A -o pid=,ppid=` output into `[pid, ppid]` pairs. */
export function parsePsTable(text: string): [number, number][] {
  const rows: [number, number][] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (match) rows.push([Number(match[1]), Number(match[2])]);
  }
  return rows;
}

/** Every descendant of `root` in a `[pid, ppid]` table, children before grandchildren. */
export function descendantsOf(root: number, table: readonly [number, number][]): number[] {
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of table) {
    if (pid === ppid) continue;
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }
  const out: number[] = [];
  const seen = new Set<number>([root]);
  const queue = [root];
  while (queue.length > 0) {
    const pid = queue.shift() as number;
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child)) continue;
      seen.add(child);
      out.push(child);
      queue.push(child);
    }
  }
  return out;
}

/** The descendants of a process on POSIX, from `ps`; empty when `ps` cannot run. */
function posixDescendants(pid: number): Promise<number[]> {
  return new Promise((resolvePromise) => {
    execFile("ps", ["-A", "-o", "pid=,ppid="], { windowsHide: true }, (error, stdout) => {
      resolvePromise(error ? [] : descendantsOf(pid, parsePsTable(String(stdout))));
    });
  });
}

/**
 * Stops a process and everything it started (milestone 8 item 22), with the preview kill code:
 * `taskkill /T /F` on Windows; on POSIX the process group kill of `killTree`, plus every
 * descendant found by `ps` first, so a child that left the group (a dev server started in the
 * background) is stopped too. Never rejects.
 */
export async function stopProcessTree(pid: number | undefined): Promise<void> {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    await killTree(pid);
    return;
  }
  const descendants = await posixDescendants(pid);
  await killTree(pid);
  for (const child of descendants) {
    try {
      process.kill(child, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

/** What the SDK passes to `spawnClaudeCodeProcess` (its `SpawnOptions`, by shape). */
export type AgentSpawnOptions = {
  command: string;
  args: string[];
  cwd?: string;
  env: Record<string, string | undefined>;
  signal: AbortSignal;
};

/**
 * Spawns the agent process the way the SDK does, but as the leader of its own process group on
 * POSIX, so `stopProcessTree` reaches what it starts. stderr is drained so a chatty process never
 * blocks on a full pipe.
 */
export function spawnAgentProcess(options: AgentSpawnOptions): ChildProcessWithoutNullStreams {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(options.env)) {
    if (value !== undefined) env[key] = value;
  }
  const child = spawn(options.command, options.args, {
    ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
    env,
    stdio: ["pipe", "pipe", "pipe"],
    detached: process.platform !== "win32",
    windowsHide: true,
    signal: options.signal,
  });
  child.stderr.resume();
  // An abort through the signal surfaces as an error event; the SDK sees the exit instead.
  child.on("error", () => undefined);
  return child;
}
