import { existsSync, mkdirSync } from "node:fs";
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

/**
 * Opens an existing factory database read-only: no folder is created, no pragma that writes is
 * set, and no migration runs. Throws when the file is missing or newer than this build.
 */
export function openReadOnly(path: string): DatabaseSync {
  if (!existsSync(path)) throw new Error(`No factory database at ${path}`);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const found = schemaVersionOf(db);
    if (found > MIGRATIONS.length) throw new NewerSchemaError(found, MIGRATIONS.length);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/**
 * Writes a consistent copy of the database at `dbPath` to `target` with `VACUUM INTO`, on its
 * own connection (design 9, step 1). It reads one snapshot and does not block writers in WAL
 * mode. Works on every supported Node version (`node:sqlite` `backup` needs 22.16). The target
 * must not exist. No migration runs on this connection.
 */
export function snapshotTo(dbPath: string, target: string): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("VACUUM INTO ?").run(target);
  } finally {
    db.close();
  }
}

/** `PRAGMA integrity_check` and `user_version` of a database file, opened read-only. */
export function integrityCheck(path: string): {
  ok: boolean;
  detail: string;
  schemaVersion: number;
} {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare("PRAGMA integrity_check").all() as { integrity_check: string }[];
    const detail = rows.map((r) => r.integrity_check).join("; ");
    return { ok: detail === "ok", detail, schemaVersion: schemaVersionOf(db) };
  } finally {
    db.close();
  }
}
