import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
  type CommandRunner,
  PREVIEW_DEFAULTS,
  type PreviewHandle,
  type PreviewHost,
  type PreviewStartInput,
  type PreviewStartResult,
  type Project,
  type ProjectHost,
  pickPort,
} from "@apptoria/core";
import { killTree, LocalCommandRunner } from "../process/local-command-runner.js";
import { appendCapped, type DevServer, startDevServer } from "../screenshots/dev-server.js";
import { answersOnOtherAddress, isPortFree } from "./free-port.js";

export type LocalPreviewHostOptions = {
  projectHost: Pick<ProjectHost, "ensureSnapshot" | "removeSnapshot">;
  /** The factory temp folder, given to install, seed, and the app. */
  tempDir: string;
  commands?: CommandRunner;
  /** Cap of `server.log` (default 256 KB). */
  logMaxBytes?: number;
  /** Injected in tests. */
  isPortFree?: (port: number) => Promise<boolean>;
  /** Injected in tests. */
  answersOnOtherAddress?: (port: number) => Promise<{ checked: string[]; answered?: string }>;
  /** How often readiness is polled (default 500 ms). */
  pollMs?: number;
};

function sleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

/** The last `lines` non-empty lines of a text. */
function lastLines(text: string, lines: number): string {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0)
    .slice(-lines)
    .join("\n");
}

function snapshotName(taskId: string, previewId: string): string {
  return `${taskId}-${previewId}`;
}

/**
 * `PreviewHost` on this machine (milestone 6 design section 7): a detached worktree pinned at
 * the commit, install and seed once, a free port of the range, the app started with the scrubbed
 * environment plus the preview variables, a readiness check on `127.0.0.1`, and the loopback
 * check. No method throws for a product or environment problem.
 */
export class LocalPreviewHost implements PreviewHost {
  readonly kind = "local";
  private readonly projectHost: LocalPreviewHostOptions["projectHost"];
  private readonly tempDir: string;
  private readonly commands: CommandRunner;
  private readonly logMaxBytes: number;
  private readonly portFree: (port: number) => Promise<boolean>;
  private readonly otherAddress: NonNullable<LocalPreviewHostOptions["answersOnOtherAddress"]>;
  private readonly pollMs: number | undefined;
  /** Servers this host started, by pid, so `stop` also closes their pipes. */
  private readonly servers = new Map<number, DevServer>();

  constructor(options: LocalPreviewHostOptions) {
    this.projectHost = options.projectHost;
    this.tempDir = options.tempDir;
    this.commands = options.commands ?? new LocalCommandRunner();
    this.logMaxBytes = options.logMaxBytes ?? PREVIEW_DEFAULTS.serverLogBytes;
    this.portFree = options.isPortFree ?? isPortFree;
    this.otherAddress = options.answersOnOtherAddress ?? ((port) => answersOnOtherAddress(port));
    this.pollMs = options.pollMs;
  }

  async prepare(input: {
    project: Project;
    taskId: string;
    previewId: string;
    commitSha: string;
    baseSha: string;
  }): ReturnType<PreviewHost["prepare"]> {
    try {
      const workspace = await this.projectHost.ensureSnapshot(input.project, {
        name: snapshotName(input.taskId, input.previewId),
        sha: input.commitSha,
        baseSha: input.baseSha,
      });
      return { ok: true, workspace };
    } catch (error) {
      const detail = (error as Error).message ?? String(error);
      return {
        ok: false,
        reason: /not a commit/i.test(detail) ? "commit_missing" : "worktree_failed",
        detail: detail.slice(0, 2000),
      };
    }
  }

  private log(file: string, text: string): void {
    appendCapped(file, text.endsWith("\n") ? text : `${text}\n`, this.logMaxBytes);
  }

  /** The first port of the range, after `preferred`, that is not taken and passes `isPortFree`. */
  private async freePort(
    input: PreviewStartInput,
    tried: Set<number>,
  ): Promise<number | undefined> {
    for (;;) {
      const port = pickPort(input.portRange, [...input.takenPorts, ...tried], input.preferredPort);
      if (port === undefined) return undefined;
      tried.add(port);
      if (await this.portFree(port)) return port;
    }
  }

  private environment(input: PreviewStartInput, port: number): Record<string, string> {
    const url = `http://localhost:${port}`;
    const app: Record<string, string> = { ...input.env, APP_PREVIEW_URL: url };
    const prefixed: Record<string, string> = {};
    for (const prefix of input.publicEnvPrefixes) {
      for (const [key, value] of Object.entries(app)) {
        if (key.startsWith("APP_PREVIEW")) prefixed[`${prefix}${key}`] = value;
      }
    }
    return {
      ...app,
      ...prefixed,
      PORT: String(port),
      HOST: "127.0.0.1",
      HOSTNAME: "127.0.0.1",
      BROWSER: "none",
      CI: "1",
      TMPDIR: this.tempDir,
      TEMP: this.tempDir,
      TMP: this.tempDir,
    };
  }

  private async runStep(
    input: PreviewStartInput,
    name: "install" | "seed",
    command: string,
    timeoutMs: number,
    env: Record<string, string>,
  ): Promise<{ ok: true } | { ok: false; detail: string }> {
    this.log(input.logFile, `$ ${command}`);
    const result = await this.commands.run({
      cwd: input.workspace.path,
      command,
      timeoutMs,
      env,
    });
    this.log(input.logFile, result.output);
    if (result.timedOut) {
      return { ok: false, detail: `${name} "${command}" timed out after ${timeoutMs} ms` };
    }
    if (result.exitCode !== 0) {
      const tail = lastLines(result.output, 5);
      return {
        ok: false,
        detail: `${name} "${command}" exited with code ${result.exitCode}${tail ? `:\n${tail}` : ""}`,
      };
    }
    return { ok: true };
  }

  async start(input: PreviewStartInput): Promise<PreviewStartResult> {
    try {
      mkdirSync(dirname(input.logFile), { recursive: true });
      mkdirSync(this.tempDir, { recursive: true });
    } catch {
      // The log is a diagnostic aid; the start goes on.
    }
    const tried = new Set<number>();
    let port = await this.freePort(input, tried);
    if (port === undefined) {
      return {
        ok: false,
        reason: "no_free_port",
        detail: `no free port in ${input.portRange[0]}-${input.portRange[1]}`,
        prepared: input.prepared,
      };
    }

    let prepared = input.prepared;
    if (!prepared) {
      const env = this.environment(input, port);
      if (input.commands.install) {
        const step = await this.runStep(
          input,
          "install",
          input.commands.install,
          input.installTimeoutMs,
          env,
        );
        if (!step.ok) return { ok: false, reason: "install_failed", detail: step.detail, prepared };
      }
      if (input.commands.seed) {
        const step = await this.runStep(
          input,
          "seed",
          input.commands.seed,
          input.seedTimeoutMs,
          env,
        );
        if (!step.ok) return { ok: false, reason: "seed_failed", detail: step.detail, prepared };
      }
      prepared = true;
    }

    // One retry on the next free port when another process took the port in between.
    for (let attempt = 1; ; attempt++) {
      const path = input.startPath ?? "";
      this.log(input.logFile, `$ ${input.commands.start}  (port ${port})`);
      const started = await startDevServer({
        cwd: input.workspace.path,
        command: input.commands.start,
        baseUrl: `http://localhost:${port}`,
        probeUrl: `http://127.0.0.1:${port}${path}`,
        readyTimeoutMs: input.readyTimeoutMs,
        tempDir: this.tempDir,
        env: this.environment(input, port),
        logFile: input.logFile,
        logMaxBytes: this.logMaxBytes,
        ...(this.pollMs !== undefined ? { pollMs: this.pollMs } : {}),
      });
      if (!started.ok) {
        const busy = !(await this.portFree(port));
        if (busy) {
          const next = attempt === 1 ? await this.freePort(input, tried) : undefined;
          if (next !== undefined) {
            port = next;
            continue;
          }
          return {
            ok: false,
            reason: "port_busy",
            detail: `port ${port} was taken by another process. ${started.reason}`.slice(0, 2000),
            prepared,
          };
        }
        return {
          ok: false,
          reason: started.code === "not_ready" ? "not_ready" : "start_failed",
          detail: started.reason.slice(0, 2000),
          prepared,
        };
      }
      const server = started.server;
      const pid = server.pid ?? 0;
      if (server.pid !== undefined) this.servers.set(server.pid, server);
      const handle: PreviewHandle = {
        pid,
        port,
        url: `http://localhost:${port}${path}`,
        exited: server.exited,
      };
      let loopback: "passed" | "skipped" = "skipped";
      if (input.requireLoopback) {
        const check = await this.otherAddress(port);
        if (check.answered !== undefined) {
          await this.stop(handle);
          return {
            ok: false,
            reason: "not_loopback",
            detail: `the app answers on ${check.answered}:${port}; start it bound to 127.0.0.1`,
            prepared,
          };
        }
        loopback = check.checked.length > 0 ? "passed" : "skipped";
      }
      return { ok: true, handle, prepared: true, loopback };
    }
  }

  async stop(handle: PreviewHandle): Promise<void> {
    const server = this.servers.get(handle.pid);
    this.servers.delete(handle.pid);
    if (server) {
      await server.stop();
    } else if (handle.pid > 0) {
      await killTree(handle.pid);
      await Promise.race([handle.exited, sleep(5000)]);
    }
    const until = Date.now() + 10_000;
    while (Date.now() < until && !(await this.portFree(handle.port))) await sleep(200);
  }

  async stopLeftover(input: { pid: number; startedAt: string }): Promise<void> {
    if (input.pid > 0) await killTree(input.pid);
  }

  async remove(input: { project: Project; taskId: string; previewId: string }): Promise<boolean> {
    try {
      return await this.projectHost.removeSnapshot(
        input.project,
        snapshotName(input.taskId, input.previewId),
      );
    } catch {
      return false;
    }
  }
}
