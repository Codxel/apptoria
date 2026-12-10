import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { request } from "node:http";
import { dirname } from "node:path";
import { killTree, scrubbedEnv } from "../process/local-command-runner.js";

/** How often the base URL is polled while the server starts. */
export const READY_POLL_MS = 500;

/** Output kept for a failure reason: the last 2 KB. */
export const OUTPUT_TAIL_BYTES = 2048;

export type DevServer = {
  /** Stops the server and every process it started, and waits until the shell exits. */
  stop(): Promise<void>;
  /** The shell's pid: the root of the process tree (milestone 6 design 7.3). */
  pid?: number;
  /** Resolves when the shell exits. Never rejects. */
  exited: Promise<{ code: number | null }>;
};

/** Appends to a log file while it is under `maxBytes`; a failed write is ignored. */
export function appendCapped(file: string, text: string | Buffer, maxBytes: number): void {
  try {
    let size = 0;
    try {
      size = statSync(file).size;
    } catch {
      // A new file.
    }
    if (size >= maxBytes) return;
    const bytes = typeof text === "string" ? Buffer.from(text, "utf8") : text;
    appendFileSync(file, bytes.subarray(0, maxBytes - size));
  } catch {
    // The log is a diagnostic aid; it never fails a start.
  }
}

export type DevServerStart =
  | {
      ok: true;
      server: DevServer;
      /** The URL that answered: `probeUrl` (or `baseUrl`), or `fallbackProbeUrl`. */
      url: string;
    }
  | { ok: false; code: "start_failed" | "not_ready" | "error"; reason: string };

/** `PORT` for the server: the explicit port of the base URL, when it has one. */
export function portOf(baseUrl: string): string | undefined {
  try {
    const port = new URL(baseUrl).port;
    return port === "" ? undefined : port;
  } catch {
    return undefined;
  }
}

/** True when the URL answers with any HTTP response (status code ignored). */
export function answers(url: string, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let done = false;
    const finish = (value: boolean) => {
      if (done) return;
      done = true;
      resolvePromise(value);
    };
    try {
      const req = request(url, { method: "GET", timeout: timeoutMs }, (res) => {
        res.resume();
        finish(true);
      });
      req.on("timeout", () => {
        req.destroy();
        finish(false);
      });
      req.on("error", () => finish(false));
      req.end();
    } catch {
      finish(false);
    }
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/**
 * Starts the product's UI command (`ui.start`) in the worktree and waits until `baseUrl` answers
 * (design 6.4, step 3). The server gets the scrubbed environment (no `ANTHROPIC_*`), `CI=1`,
 * `BROWSER=none`, `PORT` from the URL, and the factory temp folder. Never throws.
 *
 * Milestone 6 (design 7.3) adds options for previews: `env` (extra variables, over the ones
 * above), `probeUrl` (polled instead of `baseUrl`), and `logFile` (the output is appended, up to
 * `logMaxBytes`). The result carries the shell's pid and an `exited` promise. Without them the
 * behavior for screenshots is unchanged.
 */
export async function startDevServer(input: {
  cwd: string;
  command: string;
  baseUrl: string;
  readyTimeoutMs: number;
  tempDir: string;
  signal?: AbortSignal;
  pollMs?: number;
  env?: Record<string, string>;
  probeUrl?: string;
  /**
   * Polled after `probeUrl` (milestone 8 design item 7): the product's own URL, for a start
   * command that ignores `PORT`. Only pass it when nothing answered there before the start.
   */
  fallbackProbeUrl?: string;
  logFile?: string;
  logMaxBytes?: number;
}): Promise<DevServerStart> {
  const port = portOf(input.baseUrl);
  const probeUrl = input.probeUrl ?? input.baseUrl;
  const env = scrubbedEnv(process.env, {
    CI: "1",
    BROWSER: "none",
    ...(port !== undefined ? { PORT: port } : {}),
    TMPDIR: input.tempDir,
    TEMP: input.tempDir,
    TMP: input.tempDir,
    ...(input.env ?? {}),
  });
  const logFile = input.logFile;
  const logMaxBytes = input.logMaxBytes ?? 262_144;
  if (logFile !== undefined) {
    try {
      mkdirSync(dirname(logFile), { recursive: true });
    } catch {
      // The log is a diagnostic aid; the start goes on without it.
    }
  }

  let tail = Buffer.alloc(0);
  const collect = (chunk: Buffer) => {
    if (logFile !== undefined) appendCapped(logFile, chunk, logMaxBytes);
    tail = Buffer.concat([tail, chunk]);
    if (tail.byteLength > OUTPUT_TAIL_BYTES)
      tail = tail.subarray(tail.byteLength - OUTPUT_TAIL_BYTES);
  };
  const output = () => {
    const text = tail.toString("utf8").trim();
    return text ? `\n${text}` : " (no output)";
  };

  let child: ChildProcess;
  try {
    child = spawn(input.command, {
      shell: true,
      cwd: input.cwd,
      env,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    return { ok: false, code: "start_failed", reason: `could not start: ${String(error)}` };
  }
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);

  let exited: { code: number | null; error?: string } | undefined;
  const exitedPromise = new Promise<void>((resolvePromise) => {
    child.on("error", (error) => {
      exited ??= { code: null, error: error.message };
      resolvePromise();
    });
    child.on("close", (code) => {
      exited ??= { code };
      resolvePromise();
    });
  });

  const stop = async () => {
    if (exited === undefined && child.pid !== undefined) await killTree(child.pid);
    // Do not wait forever if a descendant escaped the tree and holds the pipes open.
    await Promise.race([exitedPromise, sleep(5000)]);
    child.stdout?.destroy();
    child.stderr?.destroy();
  };

  const started = Date.now();
  const pollMs = input.pollMs ?? READY_POLL_MS;
  for (;;) {
    if (exited !== undefined) {
      const how = exited.error ? `failed: ${exited.error}` : `exited with code ${exited.code}`;
      return {
        ok: false,
        code: "start_failed",
        reason: `"${input.command}" ${how} before ${probeUrl} answered. Output:${output()}`,
      };
    }
    if (input.signal?.aborted) {
      await stop();
      return { ok: false, code: "error", reason: "cancelled while the UI server was starting" };
    }
    const answered = (await answers(probeUrl))
      ? probeUrl
      : input.fallbackProbeUrl !== undefined && (await answers(input.fallbackProbeUrl))
        ? input.fallbackProbeUrl
        : undefined;
    if (answered !== undefined) {
      const pid = child.pid;
      const server: DevServer = {
        stop,
        exited: exitedPromise.then(() => ({ code: exited?.code ?? null })),
        ...(pid !== undefined ? { pid } : {}),
      };
      return { ok: true, server, url: answered };
    }
    if (Date.now() - started >= input.readyTimeoutMs) {
      await stop();
      return {
        ok: false,
        code: "not_ready",
        reason: `${probeUrl} did not answer within ${input.readyTimeoutMs} ms after "${input.command}". Output:${output()}`,
      };
    }
    await Promise.race([sleep(pollMs), exitedPromise]);
  }
}
