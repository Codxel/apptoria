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

/** The database was written by a newer factory build than this one. */
export class NewerSchemaError extends Error {
  readonly found: number;
  readonly known: number;

  constructor(found: number, known: number) {
    super("This database was written by a newer factory build. Update and rebuild the factory.");
    this.name = "NewerSchemaError";
    this.found = found;
    this.known = known;
  }
}

/**
 * Applies every pending migration in order. Safe to call from several connections. Throws
 * `NewerSchemaError` for a database newer than this build.
 */
export function migrate(db: DatabaseSync): void {
  const found = schemaVersionOf(db);
  if (found > MIGRATIONS.length) throw new NewerSchemaError(found, MIGRATIONS.length);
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
  try {
    // The busy timeout comes first: `journal_mode = WAL` takes a lock, and it fails at once with
    // "database is locked" while another process holds one (a connection closing and
    // checkpointing, or the WAL recovery after a killed process), unless the timeout is set.
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}
