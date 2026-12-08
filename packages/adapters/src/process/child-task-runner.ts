import { spawn } from "node:child_process";
import { closeSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
  type Claim,
  type RunningTask,
  type TaskRunner,
  WORKER_EXIT,
  type WorkerExit,
} from "@apptoria/core";
import { lastLine } from "../fs/log-files.js";
import { openLogFd } from "./detached.js";
import { killTree } from "./local-command-runner.js";

export type ChildProcessTaskRunnerOptions = {
  /** The CLI entry, `packages/cli/dist/main.js`. */
  entry: string;
  /** The factory folder. */
  cwd: string;
  /** `runner/tasks`: one `<task id>.log` per task, appended. */
  logDir: string;
  /** The real environment (never the values of `.env`; each worker loads that itself). */
  env: Record<string, string | undefined>;
  execPath?: string;
  execArgv?: string[];
};

const BY_CODE = new Map<number, WorkerExit["kind"]>([
  [WORKER_EXIT.settled, "settled"],
  [WORKER_EXIT.yielded, "yielded"],
  [WORKER_EXIT.locked, "locked"],
  [WORKER_EXIT.leaseInvalid, "lease_invalid"],
]);

/**
 * The phase 1 `TaskRunner` (design 4.2): one `apptoria worker T-NNNN --lease <id>` process per
 * task, in the factory folder, hidden, stdin ignored, output appended to the task log. The
 * worker writes the log itself, so it keeps working if the runner dies. `detached` on POSIX
 * only, so `killTree` reaches its process group.
 */
export class ChildProcessTaskRunner implements TaskRunner {
  constructor(private readonly options: ChildProcessTaskRunnerOptions) {}

  logPath(taskId: string): string {
    return join(this.options.logDir, `${taskId}.log`);
  }

  start(claim: Claim): RunningTask {
    const { lease } = claim;
    const log = this.logPath(lease.taskId);
    const fd = openLogFd(log);
    let child: ReturnType<typeof spawn>;
    try {
      writeSync(
        fd,
        `\n--- ${new Date().toISOString()} worker for ${lease.taskId} at ${claim.record.state}\n`,
      );
      child = spawn(
        this.options.execPath ?? process.execPath,
        [
          ...(this.options.execArgv ?? process.execArgv),
          this.options.entry,
          "worker",
          lease.taskId,
          "--lease",
          lease.leaseId,
        ],
        {
          cwd: this.options.cwd,
          env: this.options.env,
          stdio: ["ignore", fd, fd],
          windowsHide: true,
          detached: process.platform !== "win32",
        },
      );
    } finally {
      closeSync(fd);
    }
    const exit = new Promise<WorkerExit>((resolve) => {
      let done = false;
      const finish = (exit: WorkerExit) => {
        if (done) return;
        done = true;
        resolve(exit);
      };
      child.on("error", (error) =>
        finish({ kind: "crashed", detail: `could not start the worker: ${error.message}` }),
      );
      child.on("exit", (code, signal) => {
        const kind = code !== null ? BY_CODE.get(code) : undefined;
        if (kind) {
          finish({ kind } as WorkerExit);
          return;
        }
        const how = signal ? `signal ${signal}` : `exit code ${code}`;
        void lastLine(log).then(
          (line) => finish({ kind: "crashed", detail: line ? `${line} (${how})` : how }),
          () => finish({ kind: "crashed", detail: how }),
        );
      });
    });
    const pid = child.pid;
    return {
      ...(pid !== undefined ? { pid } : {}),
      exit,
      kill: () => (pid !== undefined ? killTree(pid) : Promise.resolve()),
    };
  }
}
