import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import {
  type ClaimBlocker,
  type ClaimEntry,
  ClaimEntrySchema,
  type ClaimStatus,
  claimBlockers,
  commonPaths,
  type FileClaim,
  type FileClaimStore,
  type ProjectRef,
  type TaskRef,
} from "@apptoria/core";
import { inTransaction, openDatabase } from "./open.js";
import type { SqliteOptions } from "./sqlite-task-store.js";

type Row = {
  tenant_id: string;
  task_id: string;
  project_id: string;
  seq: number;
  status: string;
  entries: string;
  plan_version: number;
  queued_at: string;
  turn_at: string | null;
  released_at: string | null;
  release_reason: string | null;
  skipped_by: string | null;
  skipped_at: string | null;
  stale_notified_at: string | null;
};

const EntriesSchema = ClaimEntrySchema.array();

/** The most entries one row keeps (the schema's bound). */
const MAX_ROW_ENTRIES = 400;

function toClaim(r: Row): FileClaim {
  const out: FileClaim = {
    tenantId: r.tenant_id,
    taskId: r.task_id,
    projectId: r.project_id,
    seq: r.seq,
    status: r.status as ClaimStatus,
    entries: EntriesSchema.parse(JSON.parse(r.entries)),
    planVersion: r.plan_version,
    queuedAt: r.queued_at,
  };
  if (r.turn_at !== null) out.turnAt = r.turn_at;
  if (r.released_at !== null) out.releasedAt = r.released_at;
  if (r.release_reason !== null) out.releaseReason = r.release_reason as "merged" | "cancelled";
  if (r.skipped_by !== null) out.skippedBy = r.skipped_by;
  if (r.skipped_at !== null) out.skippedAt = r.skipped_at;
  if (r.stale_notified_at !== null) out.staleNotifiedAt = r.stale_notified_at;
  return out;
}

/** Entries of `first`, then those of `second` whose key is new, at most `MAX_ROW_ENTRIES`. */
function unionEntries(first: readonly ClaimEntry[], second: readonly ClaimEntry[]): ClaimEntry[] {
  const out: ClaimEntry[] = [];
  const seen = new Set<string>();
  for (const e of [...first, ...second]) {
    if (seen.has(e.key) || out.length >= MAX_ROW_ENTRIES) continue;
    seen.add(e.key);
    out.push(e);
  }
  return out;
}

/**
 * `FileClaimStore` on the factory database (milestone 7 design 3.1 and 8.1). The row is the truth
 * for who holds which files and for the order of the line. Every change is one `BEGIN IMMEDIATE`
 * transaction and uses the pure rules of `core/src/turns.ts`, so two processes see one line.
 */
export class SqliteFileClaimStore implements FileClaimStore {
  private readonly db: DatabaseSync;
  private readonly now: () => Date;

  constructor(options: SqliteOptions) {
    this.db = openDatabase(options.path);
    this.now = options.now ?? (() => new Date());
  }

  private read(ref: TaskRef): FileClaim | undefined {
    const row = this.db
      .prepare("SELECT * FROM file_claims WHERE tenant_id = ? AND task_id = ?")
      .get(ref.tenantId, ref.taskId) as Row | undefined;
    return row ? toClaim(row) : undefined;
  }

  private openRows(tenantId: string, projectId: string): FileClaim[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM file_claims WHERE tenant_id = ? AND project_id = ? AND status IN ('waiting', 'holding')
         ORDER BY seq`,
      )
      .all(tenantId, projectId) as Row[];
    return rows.map(toClaim);
  }

  private blockersOf(claim: FileClaim): ClaimBlocker[] {
    return claimBlockers(claim, this.openRows(claim.tenantId, claim.projectId));
  }

  async enter(input: {
    ref: TaskRef;
    projectId: string;
    planVersion: number;
    entries: ClaimEntry[];
  }): Promise<{ claim: FileClaim; blockers: ClaimBlocker[] }> {
    const { ref } = input;
    const planEntries = unionEntries(input.entries, []);
    return inTransaction(this.db, () => {
      const at = this.now().toISOString();
      const existing = this.read(ref);
      if (!existing) {
        const max = this.db
          .prepare("SELECT MAX(seq) AS seq FROM file_claims WHERE tenant_id = ?")
          .get(ref.tenantId) as { seq: number | null };
        const seq = (max.seq ?? 0) + 1;
        const candidate = {
          taskId: ref.taskId,
          projectId: input.projectId,
          seq,
          entries: planEntries,
        };
        const blockers = claimBlockers(candidate, this.openRows(ref.tenantId, input.projectId));
        const holding = blockers.length === 0;
        this.db
          .prepare(
            `INSERT INTO file_claims (tenant_id, task_id, project_id, seq, status, entries, plan_version,
               queued_at, turn_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            ref.tenantId,
            ref.taskId,
            input.projectId,
            seq,
            holding ? "holding" : "waiting",
            JSON.stringify(planEntries),
            input.planVersion,
            at,
            holding ? at : null,
          );
        return { claim: this.read(ref) as FileClaim, blockers };
      }
      if (existing.status === "holding") {
        const built = existing.entries.filter((e) => e.source === "built");
        const entries = unionEntries(planEntries, built);
        this.db
          .prepare(
            "UPDATE file_claims SET entries = ?, plan_version = ? WHERE tenant_id = ? AND task_id = ?",
          )
          .run(JSON.stringify(entries), input.planVersion, ref.tenantId, ref.taskId);
        return { claim: this.read(ref) as FileClaim, blockers: [] };
      }
      // Waiting (or released by a switch that was turned back on): new entries, blockers again.
      const candidate = { ...existing, entries: planEntries };
      const blockers = this.blockersOf(candidate);
      const holding = blockers.length === 0;
      this.db
        .prepare(
          `UPDATE file_claims SET entries = ?, plan_version = ?, status = ?, turn_at = ?,
             released_at = NULL, release_reason = NULL
           WHERE tenant_id = ? AND task_id = ?`,
        )
        .run(
          JSON.stringify(planEntries),
          input.planVersion,
          holding ? "holding" : "waiting",
          holding ? at : null,
          ref.tenantId,
          ref.taskId,
        );
      return { claim: this.read(ref) as FileClaim, blockers };
    });
  }

  async get(ref: TaskRef): Promise<FileClaim | undefined> {
    return this.read(ref);
  }

  async list(
    tenantId: string,
    filter: { projectId?: string; statuses?: ClaimStatus[] } = {},
  ): Promise<FileClaim[]> {
    const statuses = filter.statuses ?? ["waiting", "holding"];
    if (statuses.length === 0) return [];
    const where = ["tenant_id = ?", `status IN (${statuses.map(() => "?").join(", ")})`];
    const args: SQLInputValue[] = [tenantId, ...statuses];
    if (filter.projectId !== undefined) {
      where.push("project_id = ?");
      args.push(filter.projectId);
    }
    const rows = this.db
      .prepare(`SELECT * FROM file_claims WHERE ${where.join(" AND ")} ORDER BY seq`)
      .all(...args) as Row[];
    return rows.map(toClaim);
  }

  async blockers(ref: TaskRef): Promise<ClaimBlocker[]> {
    const claim = this.read(ref);
    if (claim?.status !== "waiting") return [];
    return this.blockersOf(claim);
  }

  async addEntries(
    ref: TaskRef,
    entries: ClaimEntry[],
    planVersion?: number,
  ): Promise<ClaimBlocker[]> {
    return inTransaction(this.db, () => {
      const claim = this.read(ref);
      if (!claim || claim.status === "released") return [];
      const merged = unionEntries(claim.entries, entries);
      this.db
        .prepare(
          `UPDATE file_claims SET entries = ?, plan_version = COALESCE(?, plan_version)
           WHERE tenant_id = ? AND task_id = ?`,
        )
        .run(JSON.stringify(merged), planVersion ?? null, ref.tenantId, ref.taskId);
      const out: ClaimBlocker[] = [];
      for (const other of this.openRows(ref.tenantId, claim.projectId)) {
        if (other.taskId === ref.taskId) continue;
        const paths = commonPaths(entries, other.entries);
        if (paths.length === 0) continue;
        out.push({
          taskId: other.taskId,
          seq: other.seq,
          status: other.status as "waiting" | "holding",
          paths,
        });
      }
      return out;
    });
  }

  async skip(ref: TaskRef, by: string): Promise<FileClaim | undefined> {
    return inTransaction(this.db, () => {
      const at = this.now().toISOString();
      this.db
        .prepare(
          `UPDATE file_claims SET status = 'holding', skipped_by = ?, skipped_at = ?, turn_at = ?
           WHERE tenant_id = ? AND task_id = ? AND status = 'waiting'`,
        )
        .run(by, at, at, ref.tenantId, ref.taskId);
      return this.read(ref);
    });
  }

  async release(ref: TaskRef, reason: "merged" | "cancelled"): Promise<boolean> {
    const result = this.db
      .prepare(
        `UPDATE file_claims SET status = 'released', released_at = ?, release_reason = ?
         WHERE tenant_id = ? AND task_id = ? AND status IN ('waiting', 'holding')`,
      )
      .run(this.now().toISOString(), reason, ref.tenantId, ref.taskId);
    return Number(result.changes) > 0;
  }

  async promote(ref: ProjectRef): Promise<FileClaim[]> {
    return inTransaction(this.db, () => {
      const at = this.now().toISOString();
      const ahead: FileClaim[] = [];
      const promoted: FileClaim[] = [];
      for (const claim of this.openRows(ref.tenantId, ref.projectId)) {
        if (claim.status === "waiting" && claimBlockers(claim, ahead).length === 0) {
          this.db
            .prepare(
              `UPDATE file_claims SET status = 'holding', turn_at = ?
               WHERE tenant_id = ? AND task_id = ? AND status = 'waiting'`,
            )
            .run(at, claim.tenantId, claim.taskId);
          const now = { ...claim, status: "holding" as const, turnAt: at };
          promoted.push(now);
          ahead.push(now);
          continue;
        }
        ahead.push(claim);
      }
      return promoted;
    });
  }

  async markStaleNotified(ref: TaskRef): Promise<void> {
    this.db
      .prepare("UPDATE file_claims SET stale_notified_at = ? WHERE tenant_id = ? AND task_id = ?")
      .run(this.now().toISOString(), ref.tenantId, ref.taskId);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
