import type { DatabaseSync } from "node:sqlite";
import {
  type FailureClass,
  type FailureRecord,
  FailureRecordSchema,
  type FailureStore,
  type ProjectRef,
  type StoredFailureRecord,
} from "@apptoria/core";
import { inTransaction, openDatabase } from "./open.js";
import type { SqliteOptions } from "./sqlite-task-store.js";

type Row = { payload: string; learned_by: string | null; lesson_path: string | null };

function toRecord(row: Row): StoredFailureRecord {
  const record = FailureRecordSchema.parse(JSON.parse(row.payload));
  return {
    ...record,
    ...(row.learned_by !== null ? { learnedBy: row.learned_by } : {}),
    ...(row.lesson_path !== null ? { lessonPath: row.lesson_path } : {}),
  };
}

/**
 * `FailureStore` on the factory database (milestone 5 design 3.1 and 4.2). An index: the run
 * folder's `failures.jsonl` stays the truth.
 */
export class SqliteFailureStore implements FailureStore {
  private readonly db: DatabaseSync;

  constructor(options: SqliteOptions) {
    this.db = openDatabase(options.path);
  }

  async record(records: FailureRecord[]): Promise<void> {
    if (records.length === 0) return;
    inTransaction(this.db, () => {
      const insert = this.db.prepare(
        `INSERT OR IGNORE INTO failure_records (tenant_id, id, project_id, task_id, at, kind, step,
           machine, cause, tool, rule_id, signature, class, class_rule, summary, payload)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const r of records) {
        const first = r.denied[0];
        insert.run(
          r.tenantId,
          r.id,
          r.projectId,
          r.taskId,
          r.at,
          r.kind,
          r.step ?? null,
          r.machine ?? null,
          r.cause ?? null,
          first?.tool ?? null,
          first?.ruleId ?? r.code ?? null,
          r.signature,
          r.class,
          r.classRule,
          r.summary,
          JSON.stringify(r),
        );
      }
    });
  }

  async pendingGuidance(ref: ProjectRef, limit: number): Promise<FailureRecord[]> {
    const rows = this.db
      .prepare(
        `SELECT payload, learned_by, lesson_path FROM failure_records
         WHERE tenant_id = ? AND project_id = ? AND class = 'guidance' AND learned_by IS NULL
         ORDER BY at, id LIMIT ?`,
      )
      .all(ref.tenantId, ref.projectId, Math.max(0, limit)) as Row[];
    return rows.map((r) => {
      const { learnedBy: _l, lessonPath: _p, ...record } = toRecord(r);
      return record;
    });
  }

  async countBySignature(
    tenantId: string,
    signature: string,
    since?: string,
  ): Promise<{ records: number; tasks: number; projects: number }> {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS records, COUNT(DISTINCT task_id) AS tasks,
           COUNT(DISTINCT project_id) AS projects
         FROM failure_records WHERE tenant_id = ? AND signature = ? AND at >= ?`,
      )
      .get(tenantId, signature, since ?? "") as {
      records: number;
      tasks: number;
      projects: number;
    };
    return { records: row.records, tasks: row.tasks, projects: row.projects };
  }

  async markLearned(
    tenantId: string,
    ids: string[],
    by: string,
    lessonPath?: string,
  ): Promise<void> {
    if (ids.length === 0) return;
    inTransaction(this.db, () => {
      const update = this.db.prepare(
        `UPDATE failure_records SET learned_by = ?, lesson_path = COALESCE(?, lesson_path)
         WHERE tenant_id = ? AND id = ?`,
      );
      for (const id of ids) update.run(by, lessonPath ?? null, tenantId, id);
    });
  }

  async list(
    tenantId: string,
    filter: { class?: FailureClass; projectId?: string; since?: string; limit?: number },
  ): Promise<StoredFailureRecord[]> {
    const where = ["tenant_id = ?"];
    const params: (string | number)[] = [tenantId];
    if (filter.class !== undefined) {
      where.push("class = ?");
      params.push(filter.class);
    }
    if (filter.projectId !== undefined) {
      where.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.since !== undefined) {
      where.push("at >= ?");
      params.push(filter.since);
    }
    params.push(filter.limit ?? -1);
    const rows = this.db
      .prepare(
        `SELECT payload, learned_by, lesson_path FROM failure_records WHERE ${where.join(" AND ")}
         ORDER BY at DESC, task_id DESC, CAST(substr(id, instr(id, '#') + 1) AS INTEGER) DESC
         LIMIT ?`,
      )
      .all(...params) as Row[];
    return rows.map(toRecord);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
