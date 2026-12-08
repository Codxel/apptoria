import type { DatabaseSync } from "node:sqlite";
import type { IntakeCursors, IntakeLedger, TaskSource } from "@apptoria/core";
import { openDatabase } from "./open.js";
import type { SqliteOptions } from "./sqlite-task-store.js";

/**
 * `IntakeLedger` on the factory database (milestone 5 design 3.1 and 10): which task an external
 * request became. The first link of an item wins. Also keeps each channel's poll cursor in
 * `factory_meta` under `intake_cursor:<source>`.
 */
export class SqliteIntakeLedger implements IntakeLedger, IntakeCursors {
  private readonly db: DatabaseSync;

  constructor(options: SqliteOptions) {
    this.db = openDatabase(options.path);
  }

  async find(
    tenantId: string,
    source: TaskSource,
    externalId: string,
  ): Promise<string | undefined> {
    const row = this.db
      .prepare(
        "SELECT task_id FROM intake_items WHERE tenant_id = ? AND source = ? AND external_id = ?",
      )
      .get(tenantId, source, externalId) as { task_id: string } | undefined;
    return row?.task_id;
  }

  async link(
    tenantId: string,
    source: TaskSource,
    externalId: string,
    taskId: string,
    receivedAt: string,
  ): Promise<void> {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO intake_items (tenant_id, source, external_id, task_id, received_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(tenantId, source, externalId, taskId, receivedAt);
  }

  async cursor(tenantId: string, source: TaskSource): Promise<string | undefined> {
    const row = this.db
      .prepare("SELECT value FROM factory_meta WHERE tenant_id = ? AND key = ?")
      .get(tenantId, `intake_cursor:${source}`) as { value: string } | undefined;
    return row?.value;
  }

  async setCursor(tenantId: string, source: TaskSource, cursor: string): Promise<void> {
    this.db
      .prepare("INSERT OR REPLACE INTO factory_meta (tenant_id, key, value) VALUES (?, ?, ?)")
      .run(tenantId, `intake_cursor:${source}`, cursor);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
