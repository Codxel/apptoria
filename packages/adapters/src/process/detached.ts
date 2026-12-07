import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";

/** Opens a log file for appending (creating its folder) and returns the descriptor. */
export function openLogFd(path: string): number {
  mkdirSync(dirname(path), { recursive: true });
  return openSync(path, "a");
}

/**
 * Starts a process that outlives this one (design 5.7): `detached`, hidden on Windows, stdin
 * ignored, stdout and stderr appended to `logFile`, and `unref()` so this process can exit.
 * Installs nothing and writes nothing but the log. Returns the child's pid and a promise that
 * resolves if it exits while this process still runs.
 */
export function spawnDetached(input: {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  logFile: string;
}): { pid: number | undefined; exited: Promise<number | null> } {
  const fd = openLogFd(input.logFile);
  try {
    const child = spawn(input.command, input.args, {
      cwd: input.cwd,
      env: input.env,
      detached: true,
      windowsHide: true,
      stdio: ["ignore", fd, fd],
    });
    const exited = new Promise<number | null>((resolve) => {
      child.on("error", () => resolve(null));
      child.on("exit", (code) => resolve(code));
    });
    child.unref();
    return { pid: child.pid, exited };
  } finally {
    closeSync(fd);
  }
}
