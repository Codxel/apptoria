import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  formatTaskId,
  type NewTask,
  type TaskEvent,
  type TaskFilter,
  type TaskQueue,
  type TaskRecord,
  TaskSchema,
  type TaskState,
  type TaskStore,
  WAITING_STATES,
} from "@apptoria/core";
import { MIGRATIONS } from "./schema.js";

type TaskRow = {
  payload: string;
  state: string;
  note: string | null;
  updated_at: string;
};

type EventRow = {
  task_id: string;
  at: string;
  from_state: string | null;
  to_state: string;
  note: string | null;
};

export type SqliteOptions = {
  /** File path, or `:memory:` for tests. */
  path: string;
  /** Clock, injectable for tests. */
  now?: () => Date;
};

/** `TaskStore` and `TaskQueue` on a local SQLite file (phase 1). */
export class SqliteTaskStore implements TaskStore, TaskQueue {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: SqliteOptions) {
    if (options.path !== ":memory:") {
      mkdirSync(dirname(options.path), { recursive: true });
    }
    this.db = new DatabaseSync(options.path);
    this.now = options.now ?? (() => new Date());
    this.db.exec(
      "PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;",
    );
    this.migrate();
  }

  /** Schema version after migrations. */
  get schemaVersion(): number {
    const row = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    return row.user_version;
  }

  private migrate(): void {
    for (let v = this.schemaVersion; v < MIGRATIONS.length; v++) {
      this.inTransaction(() => {
        this.db.exec(MIGRATIONS[v] as string);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      });
    }
  }

  private inTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private toRecord(row: TaskRow): TaskRecord {
    return {
      task: TaskSchema.parse(JSON.parse(row.payload)),
      state: row.state as TaskState,
      updatedAt: row.updated_at,
      ...(row.note ? { note: row.note } : {}),
    };
  }

  private insertEvent(tenantId: string, event: TaskEvent): void {
    this.db
      .prepare(
        "INSERT INTO task_events (tenant_id, task_id, at, from_state, to_state, note) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(tenantId, event.taskId, event.at, event.from, event.to, event.note ?? null);
  }

  async create(input: NewTask): Promise<TaskRecord> {
    return this.inTransaction(() => {
      const at = this.now().toISOString();
      const seq = this.db
        .prepare(
          `INSERT INTO task_sequences (tenant_id, last_value) VALUES (?, 1)
           ON CONFLICT (tenant_id) DO UPDATE SET last_value = last_value + 1
           RETURNING last_value`,
        )
        .get(input.tenantId) as { last_value: number };
      const task = TaskSchema.parse({ ...input, id: formatTaskId(seq.last_value), createdAt: at });
      this.db
        .prepare(
          `INSERT INTO tasks (tenant_id, id, project_id, state, priority, payload, created_at, updated_at)
           VALUES (?, ?, ?, 'queued', ?, ?, ?, ?)`,
        )
        .run(task.tenantId, task.id, task.projectId, task.priority, JSON.stringify(task), at, at);
      this.insertEvent(task.tenantId, { taskId: task.id, at, from: null, to: "queued" });
      return { task, state: "queued", updatedAt: at };
    });
  }

  async get(tenantId: string, id: string): Promise<TaskRecord | undefined> {
    const row = this.db
      .prepare("SELECT payload, state, note, updated_at FROM tasks WHERE tenant_id = ? AND id = ?")
      .get(tenantId, id) as TaskRow | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  async list(tenantId: string, filter: TaskFilter = {}): Promise<TaskRecord[]> {
    const where = ["tenant_id = ?"];
    const params: string[] = [tenantId];
    if (filter.projectId) {
      where.push("project_id = ?");
      params.push(filter.projectId);
    }
    if (filter.states && filter.states.length > 0) {
      where.push(`state IN (${filter.states.map(() => "?").join(", ")})`);
      params.push(...filter.states);
    }
    const rows = this.db
      .prepare(
        `SELECT payload, state, note, updated_at FROM tasks WHERE ${where.join(" AND ")} ORDER BY id`,
      )
      .all(...params) as TaskRow[];
    return rows.map((row) => this.toRecord(row));
  }

  async transition(
    tenantId: string,
    id: string,
    expected: TaskState,
    to: TaskState,
    note?: string,
  ): Promise<TaskRecord | undefined> {
    return this.inTransaction(() => this.transitionInTx(tenantId, id, expected, to, note));
  }

  private transitionInTx(
    tenantId: string,
    id: string,
    expected: TaskState,
    to: TaskState,
    note?: string,
  ): TaskRecord | undefined {
    const at = this.now().toISOString();
    const result = this.db
      .prepare(
        "UPDATE tasks SET state = ?, note = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND state = ?",
      )
      .run(to, note ?? null, at, tenantId, id, expected);
    if (result.changes === 0) return undefined;
    this.insertEvent(tenantId, { taskId: id, at, from: expected, to, ...(note ? { note } : {}) });
    const row = this.db
      .prepare("SELECT payload, state, note, updated_at FROM tasks WHERE tenant_id = ? AND id = ?")
      .get(tenantId, id) as TaskRow;
    return this.toRecord(row);
  }

  async events(tenantId: string, id: string): Promise<TaskEvent[]> {
    const rows = this.db
      .prepare(
        "SELECT task_id, at, from_state, to_state, note FROM task_events WHERE tenant_id = ? AND task_id = ? ORDER BY seq",
      )
      .all(tenantId, id) as EventRow[];
    return rows.map((r) => ({
      taskId: r.task_id,
      at: r.at,
      from: r.from_state as TaskState | null,
      to: r.to_state as TaskState,
      ...(r.note ? { note: r.note } : {}),
    }));
  }

  async claimNext(tenantId: string): Promise<TaskRecord | undefined> {
    // BEGIN IMMEDIATE takes the write lock, so two processes never claim the same task.
    return this.inTransaction(() => {
      const next = this.db
        .prepare(
          `SELECT id FROM tasks WHERE tenant_id = ? AND state = 'queued'
         ORDER BY CASE priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, created_at, id
         LIMIT 1`,
        )
        .get(tenantId) as { id: string } | undefined;
      if (!next) return undefined;
      return this.transitionInTx(tenantId, next.id, "queued", "analyzing");
    });
  }

  async activeCount(tenantId: string): Promise<number> {
    const idle = ["queued", "done", "cancelled", ...WAITING_STATES];
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks WHERE tenant_id = ? AND state NOT IN (${idle.map(() => "?").join(", ")})`,
      )
      .get(tenantId, ...idle) as { n: number };
    return row.n;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
