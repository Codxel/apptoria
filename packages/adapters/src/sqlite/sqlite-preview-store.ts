import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import type {
  NewPreview,
  PreviewDesired,
  PreviewPatch,
  PreviewRow,
  PreviewStatus,
  PreviewStore,
  PreviewTrigger,
  ProjectRef,
  TaskRef,
} from "@apptoria/core";
import { inTransaction, openDatabase } from "./open.js";
import type { SqliteOptions } from "./sqlite-task-store.js";

type Row = {
  tenant_id: string;
  task_id: string;
  preview_id: string;
  project_id: string;
  unit_id: string;
  increment_id: string;
  commit_sha: string;
  base_sha: string;
  trigger: string;
  status: string;
  desired: string;
  reason: string | null;
  detail: string | null;
  port: number | null;
  url: string | null;
  pid: number | null;
  runner_id: string | null;
  host: string | null;
  worktree: number;
  prepared: number;
  notified: number;
  failure_recorded: number;
  requested_by: string;
  requested_at: string;
  started_at: string | null;
  stopped_at: string | null;
  removed_at: string | null;
  last_opened_at: string | null;
  expires_at: string;
};

/** Row columns for each optional or patchable field, so a patch maps to one UPDATE. */
const COLUMNS: Record<keyof PreviewPatch, string> = {
  status: "status",
  desired: "desired",
  reason: "reason",
  detail: "detail",
  port: "port",
  url: "url",
  pid: "pid",
  runnerId: "runner_id",
  host: "host",
  worktree: "worktree",
  prepared: "prepared",
  notified: "notified",
  failureRecorded: "failure_recorded",
  startedAt: "started_at",
  stoppedAt: "stopped_at",
  removedAt: "removed_at",
  lastOpenedAt: "last_opened_at",
  expiresAt: "expires_at",
};

const BOOLEAN_FIELDS = new Set<keyof PreviewPatch>([
  "worktree",
  "prepared",
  "notified",
  "failureRecorded",
]);

function opt<T>(value: T | null): T | undefined {
  return value === null ? undefined : value;
}

function toRow(r: Row): PreviewRow {
  const out: PreviewRow = {
    tenantId: r.tenant_id,
    taskId: r.task_id,
    previewId: r.preview_id,
    projectId: r.project_id,
    unitId: r.unit_id,
    incrementId: r.increment_id,
    commitSha: r.commit_sha,
    baseSha: r.base_sha,
    trigger: r.trigger as PreviewTrigger,
    status: r.status as PreviewStatus,
    desired: r.desired as PreviewDesired,
    worktree: r.worktree === 1,
    prepared: r.prepared === 1,
    notified: r.notified === 1,
    failureRecorded: r.failure_recorded === 1,
    requestedBy: r.requested_by,
    requestedAt: r.requested_at,
    expiresAt: r.expires_at,
  };
  const optional = {
    reason: opt(r.reason),
    detail: opt(r.detail),
    port: opt(r.port),
    url: opt(r.url),
    pid: opt(r.pid),
    runnerId: opt(r.runner_id),
    host: opt(r.host),
    startedAt: opt(r.started_at),
    stoppedAt: opt(r.stopped_at),
    removedAt: opt(r.removed_at),
    lastOpenedAt: opt(r.last_opened_at),
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

const counterKey = (ref: ProjectRef) => `preview_counter:${ref.tenantId}:${ref.projectId}`;

/**
 * `PreviewStore` on the factory database (milestone 6 design 3.1 and 6.2). The row is the truth
 * for the live state of a preview; `preview.json` in the run folder is the audit copy. Every
 * status change is a compare and set, so two processes never both act on one row.
 */
export class SqlitePreviewStore implements PreviewStore {
  private readonly db: DatabaseSync;

  constructor(options: SqliteOptions) {
    this.db = openDatabase(options.path);
  }

  async create(input: NewPreview): Promise<PreviewRow> {
    return inTransaction(this.db, () => {
      const ids = this.db
        .prepare("SELECT preview_id FROM previews WHERE tenant_id = ? AND task_id = ?")
        .all(input.tenantId, input.taskId) as { preview_id: string }[];
      const next = ids.reduce((max, r) => Math.max(max, Number(r.preview_id.slice(1)) || 0), 0) + 1;
      const previewId = `P${next}`;
      this.db
        .prepare(
          `INSERT INTO previews (tenant_id, task_id, preview_id, project_id, unit_id, increment_id,
             commit_sha, base_sha, trigger, status, desired, requested_by, requested_at, expires_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.tenantId,
          input.taskId,
          previewId,
          input.projectId,
          input.unitId,
          input.incrementId,
          input.commitSha,
          input.baseSha,
          input.trigger,
          input.status ?? "preparing",
          input.desired ?? "stopped",
          input.requestedBy,
          input.requestedAt,
          input.expiresAt,
        );
      return this.read({ tenantId: input.tenantId, taskId: input.taskId }, previewId) as PreviewRow;
    });
  }

  private read(ref: TaskRef, previewId: string): PreviewRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM previews WHERE tenant_id = ? AND task_id = ? AND preview_id = ?")
      .get(ref.tenantId, ref.taskId, previewId) as Row | undefined;
    return row ? toRow(row) : undefined;
  }

  async get(ref: TaskRef, previewId: string): Promise<PreviewRow | undefined> {
    return this.read(ref, previewId);
  }

  async find(ref: TaskRef, unitId: string, commitSha: string): Promise<PreviewRow | undefined> {
    const row = this.db
      .prepare(
        `SELECT * FROM previews WHERE tenant_id = ? AND task_id = ? AND unit_id = ? AND commit_sha = ?
         ORDER BY CAST(SUBSTR(preview_id, 2) AS INTEGER) LIMIT 1`,
      )
      .get(ref.tenantId, ref.taskId, unitId, commitSha) as Row | undefined;
    return row ? toRow(row) : undefined;
  }

  async list(
    tenantId: string,
    filter: {
      taskId?: string;
      projectId?: string;
      statuses?: PreviewStatus[];
      desired?: PreviewDesired;
    } = {},
  ): Promise<PreviewRow[]> {
    const where = ["tenant_id = ?"];
    const args: SQLInputValue[] = [tenantId];
    if (filter.taskId !== undefined) {
      where.push("task_id = ?");
      args.push(filter.taskId);
    }
    if (filter.projectId !== undefined) {
      where.push("project_id = ?");
      args.push(filter.projectId);
    }
    if (filter.statuses !== undefined) {
      if (filter.statuses.length === 0) return [];
      where.push(`status IN (${filter.statuses.map(() => "?").join(", ")})`);
      args.push(...filter.statuses);
    }
    if (filter.desired !== undefined) {
      where.push("desired = ?");
      args.push(filter.desired);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM previews WHERE ${where.join(" AND ")}
         ORDER BY task_id, CAST(SUBSTR(preview_id, 2) AS INTEGER)`,
      )
      .all(...args) as Row[];
    return rows.map(toRow);
  }

  async update(
    ref: TaskRef,
    previewId: string,
    expect: { status: PreviewStatus },
    patch: PreviewPatch,
  ): Promise<PreviewRow | undefined> {
    return inTransaction(this.db, () => {
      const sets: string[] = [];
      const args: SQLInputValue[] = [];
      for (const [key, value] of Object.entries(patch) as [keyof PreviewPatch, unknown][]) {
        if (value === undefined) continue;
        sets.push(`${COLUMNS[key]} = ?`);
        if (value === null) args.push(null);
        else if (BOOLEAN_FIELDS.has(key)) args.push(value ? 1 : 0);
        else args.push(value as SQLInputValue);
      }
      if (sets.length === 0) {
        const current = this.read(ref, previewId);
        return current?.status === expect.status ? current : undefined;
      }
      const result = this.db
        .prepare(
          `UPDATE previews SET ${sets.join(", ")}
           WHERE tenant_id = ? AND task_id = ? AND preview_id = ? AND status = ?`,
        )
        .run(...args, ref.tenantId, ref.taskId, previewId, expect.status);
      if (Number(result.changes) === 0) return undefined;
      return this.read(ref, previewId);
    });
  }

  async setDesired(
    ref: TaskRef,
    previewId: string,
    desired: PreviewDesired,
    reason?: string,
  ): Promise<void> {
    this.db
      .prepare(
        `UPDATE previews SET desired = ?, reason = COALESCE(?, reason)
         WHERE tenant_id = ? AND task_id = ? AND preview_id = ? AND status != 'removed'`,
      )
      .run(desired, reason ?? null, ref.tenantId, ref.taskId, previewId);
  }

  async setDesiredForTask(
    ref: TaskRef,
    desired: "stopped" | "removed",
    reason: string,
  ): Promise<number> {
    const result = this.db
      .prepare(
        `UPDATE previews SET desired = ?, reason = ?
         WHERE tenant_id = ? AND task_id = ? AND status != 'removed' AND desired != ?
           AND (? = 'removed' OR desired != 'removed')`,
      )
      .run(desired, reason, ref.tenantId, ref.taskId, desired, desired);
    return Number(result.changes);
  }

  async bumpProjectCounter(ref: ProjectRef): Promise<number> {
    return inTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO factory_meta (tenant_id, key, value) VALUES (?, ?, '1')
           ON CONFLICT (tenant_id, key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT)`,
        )
        .run(ref.tenantId, counterKey(ref));
      const row = this.db
        .prepare("SELECT value FROM factory_meta WHERE tenant_id = ? AND key = ?")
        .get(ref.tenantId, counterKey(ref)) as { value: string };
      return Number(row.value);
    });
  }

  async resetProjectCounter(ref: ProjectRef): Promise<void> {
    this.db
      .prepare("INSERT OR REPLACE INTO factory_meta (tenant_id, key, value) VALUES (?, ?, '0')")
      .run(ref.tenantId, counterKey(ref));
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
