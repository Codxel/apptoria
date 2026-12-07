import { execFile, spawn } from "node:child_process";
import type { CommandResult, CommandRunner } from "@apptoria/core";

/** Variables passed through from the factory's own environment. Nothing else is inherited. */
export const COMMAND_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "CI",
];

/** Captured output cap (stdout and stderr combined). */
export const MAX_OUTPUT_BYTES = 1024 * 1024;

const TRUNCATED_NOTICE = "\n[output truncated at 1 MB]\n";

function isAnthropic(key: string): boolean {
  return key.toUpperCase().startsWith("ANTHROPIC_");
}

/**
 * Builds the scrubbed environment for a verification command: the allowlist from `base`, then
 * `extra`, never any `ANTHROPIC_*` variable.
 */
export function scrubbedEnv(
  base: Record<string, string | undefined>,
  extra: Record<string, string> = {},
): Record<string, string> {
  const windows = process.platform === "win32";
  const allowed = new Set(
    windows ? COMMAND_ENV_ALLOWLIST.map((k) => k.toUpperCase()) : COMMAND_ENV_ALLOWLIST,
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (value === undefined || isAnthropic(key)) continue;
    if (allowed.has(windows ? key.toUpperCase() : key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (!isAnthropic(key)) env[key] = value;
  }
  return env;
}

/**
 * Kills a process and every descendant: `taskkill /pid <pid> /T /F` on Windows, a process group
 * kill on POSIX (the child must have been spawned `detached`, so it leads its own group).
 * Resolves once the kill was issued (on Windows, once `taskkill` exits). Never rejects.
 */
export function killTree(pid: number): Promise<void> {
  if (process.platform === "win32") {
    return new Promise((resolvePromise) => {
      execFile("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true }, () =>
        resolvePromise(),
      );
    });
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  return Promise.resolve();
}

/**
 * `CommandRunner` on the local machine. Commands come from repo configuration (never from model
 * output) and run through a shell so `pnpm.cmd` and friends work on Windows.
 */
export class LocalCommandRunner implements CommandRunner {
  run(input: {
    cwd: string;
    command: string;
    timeoutMs: number;
    env?: Record<string, string>;
  }): Promise<CommandResult> {
    const started = Date.now();
    return new Promise((resolvePromise) => {
      const chunks: Buffer[] = [];
      let bytes = 0;
      let truncated = false;
      let timedOut = false;
      let settled = false;

      const child = spawn(input.command, {
        shell: true,
        cwd: input.cwd,
        env: scrubbedEnv(process.env, input.env),
        detached: process.platform !== "win32",
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });

      const collect = (chunk: Buffer) => {
        if (truncated) return;
        const room = MAX_OUTPUT_BYTES - bytes;
        if (chunk.byteLength > room) {
          chunks.push(chunk.subarray(0, room));
          bytes = MAX_OUTPUT_BYTES;
          truncated = true;
        } else {
          chunks.push(chunk);
          bytes += chunk.byteLength;
        }
      };
      child.stdout?.on("data", collect);
      child.stderr?.on("data", collect);

      const finish = (exitCode: number | null, extra?: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(grace);
        let output = Buffer.concat(chunks).toString("utf8");
        if (truncated) output += TRUNCATED_NOTICE;
        if (extra) output += extra;
        resolvePromise({
          exitCode: timedOut ? null : exitCode,
          output,
          durationMs: Date.now() - started,
          timedOut,
        });
      };

      let grace: NodeJS.Timeout | undefined;
      const timer = setTimeout(() => {
        timedOut = true;
        if (child.pid !== undefined) void killTree(child.pid);
        // If a descendant escaped the tree and holds the pipes open, do not wait forever.
        grace = setTimeout(() => finish(null), 5000);
        grace.unref();
      }, input.timeoutMs);

      child.on("error", (error) => finish(null, `\n[failed to start: ${error.message}]\n`));
      child.on("close", (code) => finish(code));
    });
  }
}
