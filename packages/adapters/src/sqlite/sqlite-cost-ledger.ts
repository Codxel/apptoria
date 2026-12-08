import type { DatabaseSync } from "node:sqlite";
import type {
  CostFilter,
  CostGrouping,
  CostLedger,
  CostQuery,
  CostRow,
  SpendEntry,
} from "@apptoria/core";
import { inTransaction, openDatabase } from "./open.js";
import type { SqliteOptions } from "./sqlite-task-store.js";

/** The SQL expression of each grouping. Days and months are local to this machine. */
const GROUP_KEY: Record<CostGrouping, string> = {
  task: "task_id",
  project: "project_id",
  machine: "machine",
  provider: "provider",
  model: "model",
  day: "date(finished_at, 'localtime')",
  month: "strftime('%Y-%m', finished_at, 'localtime')",
};

/** One row of the ledger as stored. */
export type SpendRow = SpendEntry;

const BACKFILLED = "spend_backfilled";

/** `CostLedger` on the factory database (design 4.4 and section 8). */
export class SqliteCostLedger implements CostLedger {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: SqliteOptions) {
    this.db = openDatabase(options.path);
    this.now = options.now ?? (() => new Date());
  }

  async record(entries: SpendEntry[]): Promise<void> {
    if (entries.length === 0) return;
    inTransaction(this.db, () => {
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO spend (tenant_id, task_id, project_id, machine, step, provider, model,
           started_at, finished_at, cost_usd, input_tokens, output_tokens, cache_read_tokens,
           cache_creation_tokens, result)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const e of entries) {
        insert.run(
          e.tenantId,
          e.taskId,
          e.projectId,
          e.machine,
          e.step,
          e.provider ?? null,
          e.model,
          e.startedAt,
          e.finishedAt,
          e.costUsd,
          e.inputTokens,
          e.outputTokens,
          e.cacheReadTokens,
          e.cacheCreationTokens,
          e.result,
        );
      }
    });
  }

  private where(q: CostFilter): { sql: string; params: string[] } {
    const where = ["tenant_id = ?"];
    const params = [q.tenantId];
    const add = (clause: string, value: string | undefined) => {
      if (value === undefined) return;
      where.push(clause);
      params.push(value);
    };
    add("finished_at >= ?", q.since);
    add("finished_at < ?", q.until);
    add("project_id = ?", q.projectId);
    add("task_id = ?", q.taskId);
    return { sql: where.join(" AND "), params };
  }

  async total(q: CostFilter): Promise<number> {
    const { sql, params } = this.where(q);
    const row = this.db
      .prepare(`SELECT COALESCE(SUM(cost_usd), 0) AS total FROM spend WHERE ${sql}`)
      .get(...params) as { total: number };
    return row.total;
  }

  async summarize(q: CostQuery): Promise<CostRow[]> {
    const { sql, params } = this.where(q);
    const key = GROUP_KEY[q.by];
    const rows = this.db
      .prepare(
        `SELECT ${key} AS key, SUM(cost_usd) AS cost, COUNT(*) AS steps,
           SUM(input_tokens) AS input, SUM(output_tokens) AS output
         FROM spend WHERE ${sql} GROUP BY ${key} ORDER BY cost DESC, key`,
      )
      .all(...params) as {
      key: string | null;
      cost: number;
      steps: number;
      input: number;
      output: number;
    }[];
    return rows.map((r) => ({
      key: r.key,
      costUsd: r.cost,
      steps: r.steps,
      inputTokens: r.input,
      outputTokens: r.output,
    }));
  }

  /** Every row of one task, in the order the steps started (`apptoria cost T-NNNN`). */
  async entries(tenantId: string, taskId: string): Promise<SpendRow[]> {
    const rows = this.db
      .prepare(
        "SELECT * FROM spend WHERE tenant_id = ? AND task_id = ? ORDER BY started_at, machine",
      )
      .all(tenantId, taskId) as Record<string, string | number | null>[];
    return rows.map((r) => ({
      tenantId: String(r.tenant_id),
      taskId: String(r.task_id),
      projectId: String(r.project_id),
      machine: String(r.machine),
      step: String(r.step),
      ...(r.provider !== null ? { provider: String(r.provider) } : {}),
      model: String(r.model),
      startedAt: String(r.started_at),
      finishedAt: String(r.finished_at),
      costUsd: Number(r.cost_usd),
      inputTokens: Number(r.input_tokens),
      outputTokens: Number(r.output_tokens),
      cacheReadTokens: Number(r.cache_read_tokens),
      cacheCreationTokens: Number(r.cache_creation_tokens),
      result: String(r.result),
    }));
  }

  /** Whether the one-time rescan of the run folders already ran for the tenant. */
  async backfilled(tenantId: string): Promise<boolean> {
    const row = this.db
      .prepare("SELECT value FROM factory_meta WHERE tenant_id = ? AND key = ?")
      .get(tenantId, BACKFILLED);
    return row !== undefined;
  }

  async markBackfilled(tenantId: string): Promise<void> {
    this.db
      .prepare("INSERT OR REPLACE INTO factory_meta (tenant_id, key, value) VALUES (?, ?, ?)")
      .run(tenantId, BACKFILLED, this.now().toISOString());
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
