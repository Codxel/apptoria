import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import {
  type Claim,
  type ClaimOwner,
  formatTaskId,
  type Lease,
  type LeaseHistoryEntry,
  type LeaseOutcome,
  type NewTask,
  type TaskDispatch,
  type TaskEvent,
  type TaskFilter,
  type TaskQueue,
  type TaskRecord,
  TaskSchema,
  type TaskState,
  type TaskStore,
} from "@apptoria/core";
import { inTransaction, openDatabase, openReadOnly, schemaVersionOf } from "./open.js";

type TaskRow = {
  payload: string;
  state: string;
  note: string | null;
  updated_at: string;
  dispatch: string;
  not_before: string | null;
  wait_reason: string | null;
};

const TASK_COLUMNS = "payload, state, note, updated_at, dispatch, not_before, wait_reason";

type LeaseRow = {
  lease_id: string;
  tenant_id: string;
  task_id: string;
  owner_kind: string;
  runner_id: string | null;
  host: string;
  pid: number | null;
  state_at_claim: string;
  claimed_at: string;
  heartbeat_at: string;
  expires_at: string;
  request: string | null;
  requested_at: string | null;
};

function toLease(row: LeaseRow): Lease {
  return {
    leaseId: row.lease_id,
    tenantId: row.tenant_id,
    taskId: row.task_id,
    ownerKind: row.owner_kind as Lease["ownerKind"],
    ...(row.runner_id !== null ? { runnerId: row.runner_id } : {}),
    host: row.host,
    ...(row.pid !== null ? { pid: row.pid } : {}),
    stateAtClaim: row.state_at_claim as TaskState,
    claimedAt: row.claimed_at,
    heartbeatAt: row.heartbeat_at,
    expiresAt: row.expires_at,
    ...(row.request !== null ? { request: row.request as "yield" | "kill" } : {}),
    ...(row.requested_at !== null ? { requestedAt: row.requested_at } : {}),
  };
}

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
  /**
   * Open an existing database read-only, with no migration (`apptoria gate`, milestone 4 design
   * 8.4). Throws when the file does not exist. Only `SqliteTaskStore` reads it.
   */
  readOnly?: boolean;
};

/** `TaskStore` and `TaskQueue` on a local SQLite file (phase 1). */
export class SqliteTaskStore implements TaskStore, TaskQueue {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: SqliteOptions) {
    this.db = options.readOnly ? openReadOnly(options.path) : openDatabase(options.path);
    this.now = options.now ?? (() => new Date());
  }

  /** Schema version after migrations. */
  get schemaVersion(): number {
    return schemaVersionOf(this.db);
  }

  private inTransaction<T>(fn: () => T): T {
    return inTransaction(this.db, fn);
  }

  private toRecord(row: TaskRow): TaskRecord {
    return {
      task: TaskSchema.parse(JSON.parse(row.payload)),
      state: row.state as TaskState,
      updatedAt: row.updated_at,
      ...(row.note ? { note: row.note } : {}),
      dispatch: row.dispatch as TaskDispatch,
      ...(row.not_before ? { notBefore: row.not_before } : {}),
      ...(row.wait_reason ? { waitReason: row.wait_reason } : {}),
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
      return { task, state: "queued", updatedAt: at, dispatch: "manual" };
    });
  }

  async get(tenantId: string, id: string): Promise<TaskRecord | undefined> {
    const row = this.db
      .prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE tenant_id = ? AND id = ?`)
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
      .prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE ${where.join(" AND ")} ORDER BY id`)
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
      .prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, id) as TaskRow;
    return this.toRecord(row);
  }

  async patchTask(
    tenantId: string,
    id: string,
    patch: { budgetUsd?: number; note?: string; displayTitle?: string },
  ): Promise<TaskRecord> {
    return this.inTransaction(() => {
      const record = this.recordOf(tenantId, id);
      if (!record) throw new Error(`Task ${id} not found`);
      const task = TaskSchema.parse({
        ...record.task,
        ...(patch.budgetUsd !== undefined ? { budgetUsd: patch.budgetUsd } : {}),
        ...(patch.displayTitle !== undefined ? { displayTitle: patch.displayTitle } : {}),
      });
      this.db
        .prepare("UPDATE tasks SET payload = ? WHERE tenant_id = ? AND id = ?")
        .run(JSON.stringify(task), tenantId, id);
      if (patch.note !== undefined) {
        this.db
          .prepare("UPDATE tasks SET note = ?, updated_at = ? WHERE tenant_id = ? AND id = ?")
          .run(patch.note, this.now().toISOString(), tenantId, id);
      }
      return this.recordOf(tenantId, id) as TaskRecord;
    });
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

  // TaskQueue (design 4.1). Every method is one BEGIN IMMEDIATE transaction or one statement.

  private setColumns(
    tenantId: string,
    taskId: string,
    sql: string,
    params: (string | null)[],
  ): void {
    const result = this.db
      .prepare(`UPDATE tasks SET ${sql} WHERE tenant_id = ? AND id = ?`)
      .run(...params, tenantId, taskId);
    if (result.changes === 0) throw new Error(`Task ${taskId} not found`);
  }

  async enqueue(tenantId: string, taskId: string): Promise<void> {
    this.setColumns(
      tenantId,
      taskId,
      "dispatch = 'runner', not_before = NULL, wait_reason = NULL",
      [],
    );
  }

  async hold(tenantId: string, taskId: string): Promise<void> {
    this.setColumns(tenantId, taskId, "dispatch = 'manual'", []);
  }

  async defer(tenantId: string, taskId: string, notBefore: string, reason: string): Promise<void> {
    this.setColumns(tenantId, taskId, "not_before = ?, wait_reason = ?", [
      new Date(notBefore).toISOString(),
      reason,
    ]);
  }

  private liveLeaseOf(tenantId: string, taskId: string): Lease | undefined {
    const row = this.db
      .prepare(
        "SELECT * FROM task_leases WHERE tenant_id = ? AND task_id = ? AND released_at IS NULL",
      )
      .get(tenantId, taskId) as LeaseRow | undefined;
    return row ? toLease(row) : undefined;
  }

  private insertLease(
    tenantId: string,
    taskId: string,
    state: TaskState,
    owner: ClaimOwner,
    leaseMs: number,
  ): Lease {
    const now = this.now();
    const at = now.toISOString();
    const leaseId = randomBytes(16).toString("hex");
    this.db
      .prepare(
        `INSERT INTO task_leases (lease_id, tenant_id, task_id, owner_kind, runner_id, host, pid,
           state_at_claim, claimed_at, heartbeat_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        leaseId,
        tenantId,
        taskId,
        owner.kind,
        owner.runnerId ?? null,
        owner.host,
        owner.pid ?? null,
        state,
        at,
        at,
        new Date(now.getTime() + leaseMs).toISOString(),
      );
    return this.liveLeaseOf(tenantId, taskId) as Lease;
  }

  private recordOf(tenantId: string, taskId: string): TaskRecord | undefined {
    const row = this.db
      .prepare(`SELECT ${TASK_COLUMNS} FROM tasks WHERE tenant_id = ? AND id = ?`)
      .get(tenantId, taskId) as TaskRow | undefined;
    return row ? this.toRecord(row) : undefined;
  }

  async claimNext(input: {
    tenantId: string;
    owner: ClaimOwner;
    leaseMs: number;
    runnableStates: readonly TaskState[];
    maxActive: number;
  }): Promise<Claim | undefined> {
    const { tenantId, runnableStates } = input;
    if (runnableStates.length === 0) return undefined;
    // BEGIN IMMEDIATE takes the write lock, so the capacity count and the insert see the same
    // leases; the partial unique index is a second guard against two live leases for one task.
    return this.inTransaction(() => {
      if (this.countLive(tenantId) >= input.maxActive) return undefined;
      const next = this.db
        .prepare(
          `SELECT id, state FROM tasks t
           WHERE t.tenant_id = ? AND t.dispatch = 'runner'
             AND t.state IN (${runnableStates.map(() => "?").join(", ")})
             AND (t.not_before IS NULL OR t.not_before <= ?)
             AND NOT EXISTS (SELECT 1 FROM task_leases l
               WHERE l.tenant_id = t.tenant_id AND l.task_id = t.id AND l.released_at IS NULL)
           ORDER BY CASE t.priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END,
             t.created_at, t.id
           LIMIT 1`,
        )
        .get(tenantId, ...runnableStates, this.now().toISOString()) as
        | { id: string; state: TaskState }
        | undefined;
      if (!next) return undefined;
      const lease = this.insertLease(tenantId, next.id, next.state, input.owner, input.leaseMs);
      return { lease, record: this.recordOf(tenantId, next.id) as TaskRecord };
    });
  }

  async claimTask(input: {
    tenantId: string;
    taskId: string;
    owner: ClaimOwner;
    leaseMs: number;
  }): Promise<Claim | { refused: "leased"; lease: Lease } | { refused: "not_found" }> {
    const { tenantId, taskId } = input;
    return this.inTransaction(() => {
      const record = this.recordOf(tenantId, taskId);
      if (!record) return { refused: "not_found" as const };
      const live = this.liveLeaseOf(tenantId, taskId);
      if (live) return { refused: "leased" as const, lease: live };
      const lease = this.insertLease(tenantId, taskId, record.state, input.owner, input.leaseMs);
      return { lease, record };
    });
  }

  async adopt(leaseId: string, pid: number): Promise<boolean> {
    const result = this.db
      .prepare("UPDATE task_leases SET pid = ? WHERE lease_id = ? AND released_at IS NULL")
      .run(pid, leaseId);
    return result.changes > 0;
  }

  async heartbeat(
    leaseId: string,
    leaseMs: number,
  ): Promise<{ alive: boolean; request?: "yield" | "kill" }> {
    const now = this.now();
    const row = this.db
      .prepare(
        `UPDATE task_leases SET heartbeat_at = ?, expires_at = ?
         WHERE lease_id = ? AND released_at IS NULL RETURNING request`,
      )
      .get(now.toISOString(), new Date(now.getTime() + leaseMs).toISOString(), leaseId) as
      | { request: string | null }
      | undefined;
    if (!row) return { alive: false };
    return row.request
      ? { alive: true, request: row.request as "yield" | "kill" }
      : { alive: true };
  }

  async request(
    tenantId: string,
    taskId: string,
    request: "yield" | "kill",
  ): Promise<Lease | undefined> {
    return this.inTransaction(() => {
      const live = this.liveLeaseOf(tenantId, taskId);
      if (!live) return undefined;
      // A kill is never weakened to a yield, and repeating a request keeps its first time, which
      // the runner's kill grace counts from.
      if (live.request === "kill" || live.request === request) return live;
      this.db
        .prepare("UPDATE task_leases SET request = ?, requested_at = ? WHERE lease_id = ?")
        .run(request, this.now().toISOString(), live.leaseId);
      return this.liveLeaseOf(tenantId, taskId);
    });
  }

  private releaseInTx(leaseId: string, outcome: LeaseOutcome, note?: string): number {
    const row = this.db
      .prepare("SELECT tenant_id, task_id, released_at FROM task_leases WHERE lease_id = ?")
      .get(leaseId) as
      | { tenant_id: string; task_id: string; released_at: string | null }
      | undefined;
    if (!row) throw new Error(`Lease ${leaseId} not found`);
    if (row.released_at === null) {
      this.db
        .prepare(
          "UPDATE task_leases SET released_at = ?, outcome = ?, outcome_note = ? WHERE lease_id = ?",
        )
        .run(this.now().toISOString(), outcome, note ?? null, leaseId);
      const change =
        outcome === "crashed" || outcome === "expired"
          ? "abandon_count = abandon_count + 1"
          : outcome === "settled"
            ? "abandon_count = 0"
            : undefined;
      if (change) {
        this.db
          .prepare(`UPDATE tasks SET ${change} WHERE tenant_id = ? AND id = ?`)
          .run(row.tenant_id, row.task_id);
      }
    }
    const task = this.db
      .prepare("SELECT abandon_count FROM tasks WHERE tenant_id = ? AND id = ?")
      .get(row.tenant_id, row.task_id) as { abandon_count: number } | undefined;
    return task?.abandon_count ?? 0;
  }

  async release(
    leaseId: string,
    outcome: LeaseOutcome,
    note?: string,
  ): Promise<{ abandonCount: number }> {
    return this.inTransaction(() => ({ abandonCount: this.releaseInTx(leaseId, outcome, note) }));
  }

  async reap(
    tenantId: string,
    isDead: (lease: Lease) => boolean,
  ): Promise<(Lease & { abandonCount: number })[]> {
    return this.inTransaction(() =>
      this.liveLeasesNow(tenantId)
        .filter((lease) => isDead(lease))
        .map((lease) => ({ ...lease, abandonCount: this.releaseInTx(lease.leaseId, "expired") })),
    );
  }

  private liveLeasesNow(tenantId: string): Lease[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM task_leases WHERE tenant_id = ? AND released_at IS NULL ORDER BY claimed_at, task_id",
      )
      .all(tenantId) as LeaseRow[];
    return rows.map(toLease);
  }

  async liveLeases(tenantId: string): Promise<Lease[]> {
    return this.liveLeasesNow(tenantId);
  }

  private countLive(tenantId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM task_leases WHERE tenant_id = ? AND released_at IS NULL")
      .get(tenantId) as { n: number };
    return row.n;
  }

  async activeCount(tenantId: string): Promise<number> {
    return this.countLive(tenantId);
  }

  /** The task's latest leases, newest first, with how each ended (design 6.3). */
  async leaseHistory(tenantId: string, taskId: string, limit = 3): Promise<LeaseHistoryEntry[]> {
    const rows = this.db
      .prepare(
        `SELECT * FROM task_leases WHERE tenant_id = ? AND task_id = ?
         ORDER BY claimed_at DESC, lease_id LIMIT ?`,
      )
      .all(tenantId, taskId, limit) as (LeaseRow & {
      released_at: string | null;
      outcome: string | null;
      outcome_note: string | null;
    })[];
    return rows.map((row) => ({
      ...toLease(row),
      ...(row.released_at !== null ? { releasedAt: row.released_at } : {}),
      ...(row.outcome !== null ? { outcome: row.outcome as LeaseOutcome } : {}),
      ...(row.outcome_note !== null ? { outcomeNote: row.outcome_note } : {}),
    }));
  }

  /** Consecutive runs of the task that ended with no clean exit. */
  async abandonCount(tenantId: string, taskId: string): Promise<number> {
    const row = this.db
      .prepare("SELECT abandon_count FROM tasks WHERE tenant_id = ? AND id = ?")
      .get(tenantId, taskId) as { abandon_count: number } | undefined;
    return row?.abandon_count ?? 0;
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
