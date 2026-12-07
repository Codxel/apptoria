import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MIGRATIONS } from "./schema.js";

/** Current schema version of a database (`PRAGMA user_version`). */
export function schemaVersionOf(db: DatabaseSync): number {
  const row = db.prepare("PRAGMA user_version").get() as { user_version: number };
  return row.user_version;
}

/** Runs `fn` inside `BEGIN IMMEDIATE ... COMMIT`, rolling back on error. */
export function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/** Applies every pending migration in order. Safe to call from several connections. */
export function migrate(db: DatabaseSync): void {
  for (;;) {
    const applied = inTransaction(db, () => {
      // Re-read inside the write lock so two connections never apply the same migration.
      const v = schemaVersionOf(db);
      if (v >= MIGRATIONS.length) return false;
      db.exec(MIGRATIONS[v] as string);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      return true;
    });
    if (!applied) return;
  }
}

/**
 * Opens the factory database (creating its folder), sets the connection pragmas, and applies
 * migrations. `path` may be `:memory:` for tests.
 */
export function openDatabase(path: string): DatabaseSync {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}
