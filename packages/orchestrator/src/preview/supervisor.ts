import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  type Clock,
  checkPreviewSource,
  type Liveness,
  PREVIEW_REMOVE_REASONS,
  type Preview,
  type PreviewCheck,
  type PreviewFailureReason,
  type PreviewHandle,
  type PreviewHost,
  type PreviewPatch,
  type PreviewRow,
  PreviewSchema,
  type PreviewSettings,
  type PreviewStatus,
  type PreviewStore,
  type Project,
  type ProjectHost,
  type ProjectRegistry,
  type RunLog,
  type TaskRef,
  type TaskState,
  type TaskStore,
  type Workspace,
} from "@apptoria/core";
import { isSecretPath } from "@apptoria/hooks";
import { paths } from "../handlers/paths.js";
import { readPreviewFacts } from "./facts.js";
import { localDate } from "./publish.js";

/** Everything the supervisor talks to (milestone 6 design 6.3). Ports only. */
export type PreviewSupervisorDeps = {
  tenantId: string;
  previews: PreviewStore;
  host: PreviewHost;
  projectHost: Pick<ProjectHost, "listFiles" | "diff" | "readFileAt">;
  projects: Pick<ProjectRegistry, "get">;
  store: Pick<TaskStore, "get">;
  runLog: RunLog;
  notifier: {
    notify(n: { taskId: string; level: "info" | "warn"; message: string }): Promise<void>;
  };
  clock: Pick<Clock, "now">;
  settings: PreviewSettings;
  /** The runner that serves the previews, and its machine. */
  runnerId: string;
  hostName: string;
  /** Secret values of the factory environment (`secretNeedles`). */
  secrets: readonly string[];
  /** The command prefix named in notices (`corepack pnpm apptoria`). */
  prefix: string;
  /** The liveness facts of this machine, for the leftovers of a dead runner. */
  liveness: (now: Date) => Liveness;
  /** False when previews are off for this process: nothing is started. Default true. */
  enabled?: boolean;
  /** The runner log. */
  log?: (line: string) => void;
  /** A preview started and waits for the Operator (milestone 8 item 28: the desktop alert). */
  onReady?: (taskId: string, previewId: string) => Promise<void>;
};

const HOUR_MS = 3600_000;
/** Tries of a failed removal before it goes hourly (design 6.3 step 3). */
const REMOVE_TRIES = 20;
const MAX_DETAIL = 2000;

type Served = { row: PreviewRow; handle: PreviewHandle; exit?: { code: number | null } };

const keyOf = (row: Pick<PreviewRow, "taskId" | "previewId">) => `${row.taskId}/${row.previewId}`;

function lastLines(text: string, count: number): string {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .slice(-count)
    .join("\n");
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

const isRemoveReason = (reason: string | undefined): boolean =>
  reason !== undefined && (PREVIEW_REMOVE_REASONS as readonly string[]).includes(reason);

/**
 * Starts, stops, and removes previews as child processes of the runner (milestone 6 design 6.3
 * to 6.5): the rows say what should happen, the supervisor makes the machine match them. Every
 * status change is a compare and set on the previous status. It never touches a task: no event,
 * no failure record (those need the task lock).
 */
export class PreviewSupervisor {
  private readonly d: PreviewSupervisorDeps;
  private readonly served = new Map<string, Served>();
  private readonly removeTries = new Map<string, { count: number; nextAt: number }>();
  private inFlight: Promise<void> | undefined;
  private lastExpiryAt: number | undefined;

  constructor(deps: PreviewSupervisorDeps) {
    this.d = deps;
  }

  /** How many previews this supervisor serves now. */
  runningCount(): number {
    return this.served.size;
  }

  /** Once, right after the runner registered: marks what a previous runner left (design 6.5). */
  async startup(): Promise<void> {
    const now = this.d.clock.now();
    const liveness = this.d.liveness(now);
    const rows = await this.d.previews.list(this.d.tenantId, {
      statuses: ["starting", "running"],
    });
    const byTask = new Map<string, string[]>();
    for (const row of rows) {
      if (row.runnerId === this.d.runnerId) continue;
      if (
        row.pid !== undefined &&
        row.pid > 0 &&
        row.host === liveness.host &&
        liveness.isAlive(row.pid) &&
        !(row.startedAt !== undefined && liveness.beforeBoot(row.startedAt, now))
      ) {
        try {
          await this.d.host.stopLeftover({
            pid: row.pid,
            startedAt: row.startedAt ?? now.toISOString(),
          });
        } catch (error) {
          this.log(`Could not stop the leftover process of ${keyOf(row)}: ${message(error)}`);
        }
      }
      const done = await this.setStatus(row, row.status, {
        status: "stopped",
        ...this.stopDesired(row, "runner_stopped"),
        pid: null,
        stoppedAt: now.toISOString(),
      });
      if (done) byTask.set(row.taskId, [...(byTask.get(row.taskId) ?? []), row.previewId]);
    }
    for (const [taskId, ids] of byTask) {
      const newest = ids.sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0] ?? "P1";
      const count = ids.length === 1 ? "1 preview" : `${ids.length} previews`;
      await this.notify(
        taskId,
        "info",
        `${count} of ${taskId} stopped with the runner. Restart one: ${this.d.prefix} preview ${taskId} --open ${newest}`,
      );
    }
  }

  /** Called by every runner tick (design 6.3). Long work runs in the background, one start at a time. */
  async tick(): Promise<void> {
    await this.collectExits();
    await this.applyStops();
    await this.applyRemovals();
    await this.expire();
    if (this.d.enabled !== false && !this.inFlight) {
      const next = await this.nextStart();
      if (next) {
        this.inFlight = this.startOne(next).finally(() => {
          this.inFlight = undefined;
        });
      }
    }
  }

  /** Stops every preview of this runner and marks it stopped (design 6.5). Returns how many. */
  async shutdown(): Promise<number> {
    await this.idle();
    let count = 0;
    for (const [key, entry] of [...this.served]) {
      this.served.delete(key);
      try {
        await this.d.host.stop(entry.handle);
      } catch (error) {
        this.log(`Could not stop ${key}: ${message(error)}`);
      }
      const done = await this.setStatus(entry.row, "running", {
        status: "stopped",
        ...this.stopDesired(entry.row, "runner_stopped"),
        pid: null,
        stoppedAt: this.d.clock.now().toISOString(),
      });
      if (done) count += 1;
    }
    return count;
  }

  /** Resolves when no start is in flight. */
  async idle(): Promise<void> {
    while (this.inFlight) await this.inFlight;
  }

  // Step 1: exits.
  private async collectExits(): Promise<void> {
    for (const [key, entry] of [...this.served]) {
      if (!entry.exit) continue;
      this.served.delete(key);
      const code = entry.exit.code;
      const log = await this.serverLogTail(entry.row, 5);
      const detail = truncate(
        this.mask(`exit code ${code ?? "none"}${log ? `\n${log}` : ""}`),
        MAX_DETAIL,
      );
      const current = await this.d.previews.get(this.ref(entry.row), entry.row.previewId);
      const removing = current?.desired === "removed";
      const done = await this.setStatus(entry.row, "running", {
        status: "stopped",
        ...(removing ? {} : { desired: "stopped", reason: "exited" }),
        detail,
        pid: null,
        stoppedAt: this.d.clock.now().toISOString(),
      });
      if (done && !removing) {
        await this.notify(
          entry.row.taskId,
          "warn",
          `Preview ${entry.row.previewId} of ${entry.row.taskId} stopped: the app exited (code ${code ?? "none"}). Restart: ${this.d.prefix} preview ${entry.row.taskId} --open ${entry.row.previewId}`,
        );
      }
    }
  }

  // Step 2: stops asked for by the Operator.
  private async applyStops(): Promise<void> {
    const rows = await this.d.previews.list(this.d.tenantId, {
      statuses: ["running"],
      desired: "stopped",
    });
    for (const row of rows) {
      if (row.runnerId !== this.d.runnerId) continue;
      await this.stopServed(row);
      await this.setStatus(row, "running", {
        status: "stopped",
        reason: row.reason ?? "operator",
        pid: null,
        stoppedAt: this.d.clock.now().toISOString(),
      });
    }
  }

  // Step 3: removals.
  private async applyRemovals(): Promise<void> {
    const rows = await this.d.previews.list(this.d.tenantId, { desired: "removed" });
    const now = this.d.clock.now().getTime();
    for (const row of rows) {
      if (row.status === "removed" || row.status === "starting" || row.status === "preparing") {
        continue;
      }
      const key = keyOf(row);
      const tries = this.removeTries.get(key);
      if (tries && tries.count >= REMOVE_TRIES && now < tries.nextAt) continue;
      let status: PreviewStatus = row.status;
      if (row.status === "running") {
        await this.stopServed(row);
        const stopped = await this.setStatus(row, "running", {
          status: "stopped",
          pid: null,
          stoppedAt: new Date(now).toISOString(),
        });
        if (!stopped) continue;
        status = "stopped";
      }
      // A failure not recorded yet keeps its code (in `reason`) for the task's learning step.
      const keepForRecord =
        status === "failed" && !row.failureRecorded && !(await this.taskFinished(row));
      if (row.worktree) {
        const removed = await this.removeWorktree(row);
        if (!removed) {
          const count = (tries?.count ?? 0) + 1;
          this.removeTries.set(key, { count, nextAt: now + (count >= REMOVE_TRIES ? HOUR_MS : 0) });
          if (count === REMOVE_TRIES) {
            this.log(
              `The worktree of ${key} could not be deleted after ${REMOVE_TRIES} tries; trying once an hour`,
            );
          }
          continue;
        }
        this.removeTries.delete(key);
        await this.setStatus({ ...row, status }, status, { worktree: false, prepared: false });
      }
      if (keepForRecord) continue;
      await this.setStatus({ ...row, status }, status, {
        status: "removed",
        desired: "removed",
        reason: isRemoveReason(row.reason) ? (row.reason as string) : "expired",
        worktree: false,
        prepared: false,
        pid: null,
        removedAt: new Date(now).toISOString(),
      });
    }
  }

  // Step 4: expiry and the safety net for merges made with no runner, at most once an hour.
  private async expire(): Promise<void> {
    const now = this.d.clock.now();
    if (this.lastExpiryAt !== undefined && now.getTime() - this.lastExpiryAt < HOUR_MS) return;
    this.lastExpiryAt = now.getTime();
    const rows = await this.d.previews.list(this.d.tenantId, {
      statuses: ["requested", "starting", "running", "stopped", "failed"],
    });
    const states = new Map<string, TaskState | undefined>();
    for (const row of rows) {
      if (row.desired === "removed") continue;
      if (!states.has(row.taskId)) {
        states.set(row.taskId, (await this.d.store.get(this.d.tenantId, row.taskId))?.state);
      }
      const state = states.get(row.taskId);
      let reason: string | undefined;
      if (state === "done") reason = "merged";
      else if (state === "cancelled") reason = "cancelled";
      else if (Date.parse(row.expiresAt) <= now.getTime()) reason = "expired";
      if (!reason) continue;
      const keepCode = row.status === "failed" && !row.failureRecorded && reason === "expired";
      await this.d.previews.setDesired(
        this.ref(row),
        row.previewId,
        "removed",
        keepCode ? undefined : reason,
      );
    }
  }

  // Step 5: the next start.
  private async nextStart(): Promise<PreviewRow | undefined> {
    const rows = await this.d.previews.list(this.d.tenantId, {
      statuses: ["requested", "stopped", "failed"],
      desired: "running",
    });
    const at = (r: PreviewRow) => r.lastOpenedAt ?? r.requestedAt;
    return rows.sort((a, b) => at(a).localeCompare(at(b)))[0];
  }

  /** Design 6.4. Never throws. */
  private async startOne(input: PreviewRow): Promise<void> {
    const row = await this.setStatus(input, input.status, {
      status: "starting",
      runnerId: this.d.runnerId,
      host: this.d.hostName,
      reason: null,
      detail: null,
    });
    if (!row) return;
    try {
      const evicted = await this.makeRoom(row);
      await this.makeDiskRoom(row);

      const project = await this.d.projects.get({
        tenantId: row.tenantId,
        projectId: row.projectId,
      });
      if (!project) {
        await this.fail(row, "internal_error", `product ${row.projectId} is not registered`);
        return;
      }
      const prepared = await this.d.host.prepare({
        project,
        taskId: row.taskId,
        previewId: row.previewId,
        commitSha: row.commitSha,
        baseSha: row.baseSha,
      });
      if (!prepared.ok) {
        await this.fail(row, prepared.reason, prepared.detail);
        return;
      }
      const withTree = (await this.setStatus(row, "starting", { worktree: true })) ?? row;

      const checks = await this.sourceChecks(withTree, prepared.workspace);
      if (checks.failed) {
        await this.fail(withTree, "secret_in_source", checks.failed, checks.list);
        return;
      }

      const facts = await readPreviewFacts(this.d.projectHost, project, row.commitSha);
      const start = facts.commands.start;
      if (!start) {
        await this.fail(
          withTree,
          "no_start_command",
          "no start command: add the script preview to package.json or preview.start to brain/factory.json",
          checks.list,
        );
        return;
      }
      const preview = await this.readPreview(row);
      const date = localDate(new Date(row.requestedAt));
      const logFile = await this.logFile(row);
      const taken = (
        await this.d.previews.list(this.d.tenantId, { statuses: ["running", "starting"] })
      )
        .filter((r) => r.runnerId === this.d.runnerId && keyOf(r) !== keyOf(row))
        .map((r) => r.port)
        .filter((p): p is number => p !== undefined);
      const result = await this.d.host.start({
        workspace: prepared.workspace,
        commands: {
          start,
          ...(facts.commands.install ? { install: facts.commands.install } : {}),
          ...(facts.commands.seed ? { seed: facts.commands.seed } : {}),
        },
        prepared: withTree.prepared,
        env: {
          APP_PREVIEW: "1",
          APP_PREVIEW_LABEL: preview?.label ?? `${row.taskId} ${row.previewId}`,
          APP_PREVIEW_TASK: row.taskId,
          APP_PREVIEW_ID: row.previewId,
          APP_PREVIEW_DATE: date,
        },
        publicEnvPrefixes: facts.factoryJson?.preview?.publicEnvPrefixes ?? [],
        portRange: this.d.settings.portRange,
        takenPorts: taken,
        ...(row.port !== undefined ? { preferredPort: row.port } : {}),
        ...(facts.factoryJson?.preview?.path ? { startPath: facts.factoryJson.preview.path } : {}),
        readyTimeoutMs:
          facts.factoryJson?.preview?.readyTimeoutMs ?? this.d.settings.readyTimeoutMs,
        installTimeoutMs: this.d.settings.installTimeoutMs,
        seedTimeoutMs: this.d.settings.seedTimeoutMs,
        requireLoopback: this.d.settings.requireLoopback,
        logFile,
      });
      if (!result.ok) {
        if (result.prepared && !withTree.prepared) {
          await this.setStatus(withTree, "starting", { prepared: true });
        }
        await this.fail(withTree, result.reason, result.detail, checks.list);
        return;
      }
      const handle = result.handle;
      const running = await this.setStatus(withTree, "starting", {
        status: "running",
        port: handle.port,
        url: handle.url,
        pid: handle.pid,
        startedAt: this.d.clock.now().toISOString(),
        stoppedAt: null,
        prepared: true,
        worktree: true,
      });
      if (!running) {
        await this.d.host.stop(handle);
        return;
      }
      const entry: Served = { row: running, handle };
      this.served.set(keyOf(running), entry);
      void handle.exited.then((exit) => {
        entry.exit = exit;
      });
      await this.writeAudit(running, [
        ...checks.list,
        { name: "scrubbed_env", status: "passed" },
        { name: "loopback", status: result.loopback },
      ]);
      if (!running.notified) {
        await this.notify(row.taskId, "info", await this.readyText(running, preview, evicted));
        await this.d.onReady?.(row.taskId, running.previewId).catch(() => undefined);
        await this.d.previews.update(
          this.ref(running),
          running.previewId,
          { status: "running" },
          {
            notified: true,
          },
        );
      }
    } catch (error) {
      await this.fail(row, "internal_error", message(error));
    }
  }

  /** Design 6.4 step 2: stops the oldest running preview when this start goes over the limit. */
  private async makeRoom(row: PreviewRow): Promise<PreviewRow | undefined> {
    const mine = (
      await this.d.previews.list(this.d.tenantId, { statuses: ["running", "starting"] })
    ).filter((r) => r.runnerId === this.d.runnerId);
    if (mine.length <= this.d.settings.maxRunning) return undefined;
    const oldest = mine
      .filter((r) => r.status === "running" && keyOf(r) !== keyOf(row))
      .sort((a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""))[0];
    if (!oldest) return undefined;
    await this.stopServed(oldest);
    return this.setStatus(oldest, "running", {
      status: "stopped",
      desired: oldest.desired === "removed" ? "removed" : "stopped",
      reason: oldest.desired === "removed" ? (oldest.reason ?? null) : "evicted",
      pid: null,
      stoppedAt: this.d.clock.now().toISOString(),
    });
  }

  /** Design 6.4 step 3: deletes the worktree of the oldest stopped preview at the disk limit. */
  private async makeDiskRoom(row: PreviewRow): Promise<void> {
    const rows = await this.d.previews.list(this.d.tenantId, {
      statuses: ["requested", "starting", "running", "stopped", "failed"],
    });
    const others = rows.filter((r) => r.worktree && keyOf(r) !== keyOf(row));
    if (others.length < this.d.settings.maxWorktrees) return;
    const candidates = others
      .filter((r) => r.status === "stopped" || r.status === "failed")
      .sort((a, b) => (a.stoppedAt ?? a.requestedAt).localeCompare(b.stoppedAt ?? b.requestedAt));
    let over = others.length - this.d.settings.maxWorktrees + 1;
    for (const victim of candidates) {
      if (over <= 0) break;
      if (await this.removeWorktree(victim)) {
        await this.setStatus(victim, victim.status, { worktree: false, prepared: false });
        over -= 1;
      }
    }
  }

  private async sourceChecks(
    row: PreviewRow,
    ws: Workspace,
  ): Promise<{ list: PreviewCheck[]; failed?: string }> {
    const files = await this.d.projectHost.listFiles(ws);
    const { patch } = await this.d.projectHost.diff(ws, row.baseSha);
    const result = checkPreviewSource({
      files,
      patch,
      secrets: this.d.secrets,
      isSecretPath,
    });
    for (const file of result.deleteFiles) {
      rmSync(join(ws.path, ...file.split("/")), { force: true });
    }
    return { list: result.checks, ...(result.failed ? { failed: result.failed.detail } : {}) };
  }

  /** Design 6.4 step 8. */
  private async fail(
    row: PreviewRow,
    reason: PreviewFailureReason,
    detail: string,
    checks?: PreviewCheck[],
  ): Promise<void> {
    try {
      const failed = await this.setStatus(row, "starting", {
        status: "failed",
        desired: "stopped",
        reason,
        detail: truncate(this.mask(detail), MAX_DETAIL),
        pid: null,
        failureRecorded: false,
        stoppedAt: this.d.clock.now().toISOString(),
      });
      if (!failed) return;
      if (checks) await this.writeAudit(failed, checks);
      if (!failed.notified) {
        const line = this.mask(detail)
          .split(/\r?\n/)
          .find((l) => l.trim() !== "")
          ?.trim();
        await this.notify(
          row.taskId,
          "warn",
          `Preview ${row.previewId} of ${row.taskId} did not start (${reason}): ${truncate(line ?? reason, 300)}. The task continues. Retry: ${this.d.prefix} preview ${row.taskId} --open ${row.previewId}`,
        );
        await this.d.previews.update(
          this.ref(failed),
          failed.previewId,
          { status: "failed" },
          {
            notified: true,
          },
        );
      }
    } catch (error) {
      this.log(`Could not record the failed start of ${keyOf(row)}: ${message(error)}`);
    }
  }

  private async readyText(
    row: PreviewRow,
    preview: Preview | undefined,
    evicted: PreviewRow | undefined,
  ): Promise<string> {
    const ref = this.ref(row);
    const note = (await this.d.runLog.readText(ref, paths.previewNote(row.previewId))) ?? "";
    const titles = [...note.matchAll(/^\d+\. \*\*(.+?)\*\*/gm)].map((m) => m[1] ?? "").slice(0, 3);
    const folder = await this.d.runLog
      .localDir(ref, paths.previewFolder(row.previewId))
      .catch(() => undefined);
    const notePath = folder ? join(folder, "what-to-test.md") : undefined;
    const title = preview?.incrementTitle ? `: ${preview.incrementTitle}` : "";
    const parts = [
      `Preview ${row.previewId} of ${row.taskId} is ready: ${row.url} (${row.incrementId}${title}).`,
      ...(titles.length > 0 ? [`What to test: ${titles.join("; ")}.`] : []),
      `Note: ${notePath ?? paths.previewNote(row.previewId)}.`,
      `Open it: ${this.d.prefix} preview ${row.taskId} --open ${row.previewId}.`,
      `Comment: ${this.d.prefix} preview ${row.taskId} --feedback "<text>".`,
    ];
    if (evicted) {
      parts.push(`${evicted.previewId} of ${evicted.taskId} was stopped to make room.`);
    }
    return parts.join(" ");
  }

  /** The desired state and reason of a stop: a removal that was asked for is kept. */
  private stopDesired(row: PreviewRow, reason: string): PreviewPatch {
    return row.desired === "removed" ? {} : { desired: "stopped", reason };
  }

  private async stopServed(row: PreviewRow): Promise<void> {
    const key = keyOf(row);
    const entry = this.served.get(key);
    if (!entry) return;
    this.served.delete(key);
    try {
      await this.d.host.stop(entry.handle);
    } catch (error) {
      this.log(`Could not stop ${key}: ${message(error)}`);
    }
  }

  private async removeWorktree(row: PreviewRow): Promise<boolean> {
    const project = await this.d.projects.get({
      tenantId: row.tenantId,
      projectId: row.projectId,
    });
    if (!project) return true;
    try {
      return await this.d.host.remove({
        project: project as Project,
        taskId: row.taskId,
        previewId: row.previewId,
      });
    } catch {
      return false;
    }
  }

  private async taskFinished(row: PreviewRow): Promise<boolean> {
    const state = (await this.d.store.get(this.d.tenantId, row.taskId))?.state;
    return state === "done" || state === "cancelled";
  }

  /** Compare and set, then the audit copy and one history line. */
  private async setStatus(
    row: PreviewRow,
    expect: PreviewStatus,
    patch: PreviewPatch,
  ): Promise<PreviewRow | undefined> {
    const updated = await this.d.previews.update(
      this.ref(row),
      row.previewId,
      { status: expect },
      patch,
    );
    if (!updated) return undefined;
    const entry = this.served.get(keyOf(updated));
    if (entry) entry.row = updated;
    if (patch.status !== undefined && patch.status !== expect) {
      await this.writeAudit(updated);
      await this.history(updated);
    }
    return updated;
  }

  private async readPreview(row: PreviewRow): Promise<Preview | undefined> {
    return PreviewSchema.safeParse(
      await this.d.runLog.readJson(this.ref(row), paths.preview(row.previewId)),
    ).data;
  }

  /** Rewrites `preview.json` from the row (design 3.1: the row is the truth). */
  private async writeAudit(row: PreviewRow, checks?: PreviewCheck[]): Promise<void> {
    try {
      const old = await this.readPreview(row);
      if (!old) return;
      const {
        reason: _r,
        detail: _d,
        url: _u,
        port: _p,
        pid: _pid,
        runnerId: _run,
        startedAt: _s,
        stoppedAt: _st,
        removedAt: _rm,
        ...rest
      } = old;
      const next = PreviewSchema.safeParse({
        ...rest,
        status: row.status,
        desired: row.desired,
        ...(row.reason !== undefined ? { reason: row.reason } : {}),
        ...(row.detail !== undefined ? { detail: row.detail } : {}),
        ...(row.url !== undefined ? { url: row.url } : {}),
        ...(row.port !== undefined ? { port: row.port } : {}),
        ...(row.pid !== undefined ? { pid: row.pid } : {}),
        ...(row.runnerId !== undefined ? { runnerId: row.runnerId } : {}),
        ...(row.startedAt !== undefined ? { startedAt: row.startedAt } : {}),
        ...(row.stoppedAt !== undefined ? { stoppedAt: row.stoppedAt } : {}),
        ...(row.removedAt !== undefined ? { removedAt: row.removedAt } : {}),
        ...(checks ? { checks } : {}),
      });
      if (next.success) {
        await this.d.runLog.writeJson(
          this.ref(row),
          paths.preview(row.previewId),
          next.data,
          "internal",
        );
      }
    } catch (error) {
      this.log(`Could not write preview.json of ${keyOf(row)}: ${message(error)}`);
    }
  }

  private async history(row: PreviewRow): Promise<void> {
    const firstLine = row.detail?.split(/\r?\n/)[0];
    const line = {
      at: this.d.clock.now().toISOString(),
      status: row.status,
      desired: row.desired,
      ...(row.reason !== undefined ? { reason: row.reason } : {}),
      ...(firstLine ? { detail: truncate(firstLine, 300) } : {}),
      ...(row.url !== undefined && row.status === "running" ? { url: row.url } : {}),
      runnerId: this.d.runnerId,
    };
    try {
      await this.d.runLog.appendLine(
        this.ref(row),
        paths.previewHistory(row.previewId),
        JSON.stringify(line),
      );
    } catch (error) {
      this.log(`Could not append the history of ${keyOf(row)}: ${message(error)}`);
    }
  }

  /** The absolute path of `server.log`; the run log is on local disk in phase 1. */
  private async logFile(row: PreviewRow): Promise<string> {
    const dir = await this.d.runLog.localDir(this.ref(row), paths.previewFolder(row.previewId));
    if (!dir) throw new Error("the run folder is not on local disk");
    return join(dir, "server.log");
  }

  private async serverLogTail(row: PreviewRow, count: number): Promise<string> {
    const text = await this.d.runLog
      .readText(this.ref(row), paths.previewLog(row.previewId))
      .catch(() => undefined);
    return text ? lastLines(text, count) : "";
  }

  private mask(text: string): string {
    let out = text;
    const secrets = this.d.secrets.filter((s) => s.length >= 4).sort((a, b) => b.length - a.length);
    for (const secret of secrets) out = out.split(secret).join("***");
    return out;
  }

  private ref(row: Pick<PreviewRow, "tenantId" | "taskId">): TaskRef {
    return { tenantId: row.tenantId, taskId: row.taskId };
  }

  private async notify(taskId: string, level: "info" | "warn", text: string): Promise<void> {
    try {
      await this.d.notifier.notify({ taskId, level, message: text });
    } catch (error) {
      this.log(`Could not send a notice for ${taskId}: ${message(error)}`);
    }
  }

  private log(line: string): void {
    this.d.log?.(line);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
