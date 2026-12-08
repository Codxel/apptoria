import type { DatabaseSync } from "node:sqlite";
import type {
  BrainEntryIndex,
  BrainEntryRow,
  BrainLayer,
  EntryKind,
  EntryLevel,
  EntryStatus,
} from "@apptoria/core";
import { inTransaction, openDatabase } from "./open.js";
import type { SqliteOptions } from "./sqlite-task-store.js";

type Row = {
  tenant_id: string;
  task_id: string;
  entry_id: string;
  project_id: string;
  layer: string;
  kind: string;
  level: string;
  status: string;
  title: string;
  path: string | null;
  updated_at: string;
};

function toEntry(r: Row): BrainEntryRow {
  return {
    tenantId: r.tenant_id,
    taskId: r.task_id,
    entryId: r.entry_id,
    projectId: r.project_id,
    layer: r.layer as BrainLayer,
    kind: r.kind as EntryKind,
    level: r.level as EntryLevel,
    status: r.status as EntryStatus,
    title: r.title,
    ...(r.path !== null ? { path: r.path } : {}),
    updatedAt: r.updated_at,
  };
}

/**
 * `BrainEntryIndex` on the factory database (milestone 5 design 3.1 and 4.2). An index:
 * `07-learning/proposal.json` in the run folder stays the truth.
 */
export class SqliteBrainEntryIndex implements BrainEntryIndex {
  private readonly db: DatabaseSync;

  constructor(options: SqliteOptions) {
    this.db = openDatabase(options.path);
  }

  async upsert(rows: BrainEntryRow[]): Promise<void> {
    if (rows.length === 0) return;
    inTransaction(this.db, () => {
      const insert = this.db.prepare(
        `INSERT OR REPLACE INTO brain_entries (tenant_id, task_id, entry_id, project_id, layer, kind,
           level, status, title, path, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of rows) {
        insert.run(
          r.tenantId,
          r.taskId,
          r.entryId,
          r.projectId,
          r.layer,
          r.kind,
          r.level,
          r.status,
          r.title,
          r.path ?? null,
          r.updatedAt,
        );
      }
    });
  }

  async list(
    tenantId: string,
    filter: { projectId?: string; statuses?: EntryStatus[]; taskId?: string },
  ): Promise<BrainEntryRow[]> {
    const where = ["tenant_id = ?"];
    const params: string[] = [tenantId];
    if (filter.projectId !== undefined) {
      where.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.taskId !== undefined) {
      where.push("task_id = ?");
      params.push(filter.taskId);
    }
    if (filter.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      where.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      params.push(...filter.statuses);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM brain_entries WHERE ${where.join(" AND ")}
         ORDER BY project_id, task_id, CAST(substr(entry_id, 2) AS INTEGER)`,
      )
      .all(...params) as Row[];
    return rows.map(toEntry);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
