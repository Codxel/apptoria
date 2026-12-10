import { type TaskState, TERMINAL_STATES } from "@apptoria/core";
import { inTransaction, openDatabase } from "./open.js";

/**
 * Every table that holds rows of a task, with the column that names the task. `apptoria prune`
 * removes a task's rows from all of them; a test checks that every table with a `task_id`
 * column is listed here, so a new table cannot be forgotten. `task_sequences` is not listed on
 * purpose: it keeps the last id handed out, so a pruned id is never given again.
 */
export const TASK_TABLES: readonly { table: string; column: string }[] = [
  { table: "tasks", column: "id" },
  { table: "task_events", column: "task_id" },
  { table: "task_leases", column: "task_id" },
  { table: "spend", column: "task_id" },
  { table: "failure_records", column: "task_id" },
  { table: "brain_entries", column: "task_id" },
  { table: "intake_items", column: "task_id" },
  { table: "previews", column: "task_id" },
  { table: "file_claims", column: "task_id" },
];

/** A task of the range is not finished, or a process still holds it: nothing was removed. */
export class PruneRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PruneRefusedError";
  }
}

export type PruneResult = {
  /** Rows removed, per table, in the order of `TASK_TABLES`. */
  rows: Record<string, number>;
  /** The spend of the removed `spend` rows, in USD. */
  spendUsd: number;
  /** The last task id number handed out; the next task gets the one after it. */
  lastSequence: number;
};

/**
 * Removes every row of the given tasks in one `BEGIN IMMEDIATE` transaction. Inside the write
 * lock it checks again that each task exists, is `done` or `cancelled`, and has no live lease;
 * otherwise it throws `PruneRefusedError` and removes nothing. Files are the caller's job, after
 * this returns.
 */
export function pruneTaskRows(input: {
  path: string;
  tenantId: string;
  taskIds: readonly string[];
}): PruneResult {
  const db = openDatabase(input.path);
  try {
    return inTransaction(db, () => {
      const problems: string[] = [];
      for (const id of input.taskIds) {
        const row = db
          .prepare("SELECT state FROM tasks WHERE tenant_id = ? AND id = ?")
          .get(input.tenantId, id) as { state: string } | undefined;
        if (!row) problems.push(`${id} does not exist`);
        else if (!TERMINAL_STATES.has(row.state as TaskState)) {
          problems.push(`${id} is ${row.state}`);
        }
        const live = db
          .prepare(
            "SELECT 1 FROM task_leases WHERE tenant_id = ? AND task_id = ? AND released_at IS NULL",
          )
          .get(input.tenantId, id);
        if (live) problems.push(`${id} is held by a running process`);
      }
      if (problems.length > 0) {
        throw new PruneRefusedError(`Nothing was removed: ${problems.join("; ")}`);
      }
      let spendUsd = 0;
      for (const id of input.taskIds) {
        const sum = db
          .prepare(
            "SELECT COALESCE(SUM(cost_usd), 0) AS total FROM spend WHERE tenant_id = ? AND task_id = ?",
          )
          .get(input.tenantId, id) as { total: number };
        spendUsd += Number(sum.total);
      }
      const rows: Record<string, number> = {};
      for (const { table, column } of TASK_TABLES) {
        const statement = db.prepare(`DELETE FROM ${table} WHERE tenant_id = ? AND ${column} = ?`);
        let count = 0;
        for (const id of input.taskIds) {
          count += Number(statement.run(input.tenantId, id).changes);
        }
        rows[table] = count;
      }
      const seq = db
        .prepare("SELECT last_value FROM task_sequences WHERE tenant_id = ?")
        .get(input.tenantId) as { last_value: number } | undefined;
      return { rows, spendUsd, lastSequence: seq?.last_value ?? 0 };
    });
  } finally {
    db.close();
  }
}
