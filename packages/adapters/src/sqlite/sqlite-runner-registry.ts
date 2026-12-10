import type { DatabaseSync } from "node:sqlite";
import type { RunnerInfo, RunnerRegistry } from "@apptoria/core";
import { inTransaction, openDatabase } from "./open.js";
import type { SqliteOptions } from "./sqlite-task-store.js";

type RunnerRow = {
  runner_id: string;
  tenant_id: string;
  host: string;
  pid: number;
  build: string;
  slots: number;
  started_at: string;
  heartbeat_at: string;
  status_note: string | null;
  stop_request: string | null;
  stopped_at: string | null;
};

function toRunner(row: RunnerRow): RunnerInfo {
  return {
    runnerId: row.runner_id,
    tenantId: row.tenant_id,
    host: row.host,
    pid: row.pid,
    build: row.build,
    slots: row.slots,
    startedAt: row.started_at,
    heartbeatAt: row.heartbeat_at,
    ...(row.status_note !== null ? { statusNote: row.status_note } : {}),
    ...(row.stop_request !== null ? { stopRequest: row.stop_request as "drain" | "now" } : {}),
    ...(row.stopped_at !== null ? { stoppedAt: row.stopped_at } : {}),
  };
}

/** The `factory_meta` key of the runner's daily cap (milestone 8 item 31). */
const RUNNER_DAILY_CAP = "runner_daily_cap";

/** `RunnerRegistry` on the factory database (design 4.3). Every write is one transaction. */
export class SqliteRunnerRegistry implements RunnerRegistry {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: SqliteOptions) {
    this.db = openDatabase(options.path);
    this.now = options.now ?? (() => new Date());
  }

  private get(runnerId: string): RunnerInfo | undefined {
    const row = this.db.prepare("SELECT * FROM runners WHERE runner_id = ?").get(runnerId) as
      | RunnerRow
      | undefined;
    return row ? toRunner(row) : undefined;
  }

  /**
   * Milestone 8 item 31: the effective daily cap the runner uses, recorded when it starts, so
   * `apptoria status` shows the runner's value and not the caller's.
   */
  async recordDailyCap(
    tenantId: string,
    input: { runnerId: string; capUsd?: number; source: string },
  ): Promise<void> {
    this.db
      .prepare("INSERT OR REPLACE INTO factory_meta (tenant_id, key, value) VALUES (?, ?, ?)")
      .run(tenantId, RUNNER_DAILY_CAP, JSON.stringify(input));
  }

  /** The daily cap the runner recorded, if it is the given runner's. */
  async dailyCap(
    tenantId: string,
    runnerId: string,
  ): Promise<{ capUsd?: number; source: string } | undefined> {
    const row = this.db
      .prepare("SELECT value FROM factory_meta WHERE tenant_id = ? AND key = ?")
      .get(tenantId, RUNNER_DAILY_CAP) as { value: string } | undefined;
    if (!row) return undefined;
    try {
      const parsed = JSON.parse(row.value) as {
        runnerId?: unknown;
        capUsd?: unknown;
        source?: unknown;
      };
      if (parsed.runnerId !== runnerId || typeof parsed.source !== "string") return undefined;
      return {
        ...(typeof parsed.capUsd === "number" ? { capUsd: parsed.capUsd } : {}),
        source: parsed.source,
      };
    } catch {
      return undefined;
    }
  }

  /** Runners not marked stopped, newest first. */
  private unstopped(tenantId: string): RunnerInfo[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM runners WHERE tenant_id = ? AND stopped_at IS NULL ORDER BY started_at DESC, runner_id",
      )
      .all(tenantId) as RunnerRow[];
    return rows.map(toRunner);
  }

  private stopInTx(runnerId: string, reason: string): void {
    this.db
      .prepare(
        "UPDATE runners SET stopped_at = ?, stop_reason = ? WHERE runner_id = ? AND stopped_at IS NULL",
      )
      .run(this.now().toISOString(), reason, runnerId);
  }

  async register(
    input: Omit<RunnerInfo, "heartbeatAt" | "startedAt" | "stoppedAt" | "stopRequest">,
    isDead: (runner: RunnerInfo) => boolean,
  ): Promise<{ registered: true; runner: RunnerInfo } | { registered: false; live: RunnerInfo }> {
    return inTransaction(this.db, () => {
      for (const runner of this.unstopped(input.tenantId)) {
        if (!isDead(runner)) return { registered: false as const, live: runner };
        this.stopInTx(runner.runnerId, "found dead by a new runner");
      }
      const at = this.now().toISOString();
      this.db
        .prepare(
          `INSERT INTO runners (runner_id, tenant_id, host, pid, build, slots, started_at,
             heartbeat_at, status_note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.runnerId,
          input.tenantId,
          input.host,
          input.pid,
          input.build,
          input.slots,
          at,
          at,
          input.statusNote ?? null,
        );
      return { registered: true as const, runner: this.get(input.runnerId) as RunnerInfo };
    });
  }

  async heartbeat(
    runnerId: string,
    statusNote?: string,
  ): Promise<{ stopRequest?: "drain" | "now" }> {
    const row = this.db
      .prepare(
        `UPDATE runners SET heartbeat_at = ?, status_note = ?
         WHERE runner_id = ? AND stopped_at IS NULL RETURNING stop_request`,
      )
      .get(this.now().toISOString(), statusNote ?? null, runnerId) as
      | { stop_request: string | null }
      | undefined;
    // A runner whose row is gone or marked stopped must not keep claiming work.
    if (!row) return { stopRequest: "now" };
    return row.stop_request ? { stopRequest: row.stop_request as "drain" | "now" } : {};
  }

  async requestStop(tenantId: string, mode: "drain" | "now"): Promise<RunnerInfo | undefined> {
    return inTransaction(this.db, () => {
      const runners = this.unstopped(tenantId);
      for (const runner of runners) {
        if (runner.stopRequest === "now") continue;
        this.db
          .prepare("UPDATE runners SET stop_request = ? WHERE runner_id = ?")
          .run(mode, runner.runnerId);
      }
      const newest = runners[0];
      return newest ? this.get(newest.runnerId) : undefined;
    });
  }

  async markStopped(runnerId: string, reason: string): Promise<void> {
    inTransaction(this.db, () => this.stopInTx(runnerId, reason));
  }

  async live(
    tenantId: string,
    isDead: (runner: RunnerInfo) => boolean,
  ): Promise<RunnerInfo | undefined> {
    return this.unstopped(tenantId).find((runner) => !isDead(runner));
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
