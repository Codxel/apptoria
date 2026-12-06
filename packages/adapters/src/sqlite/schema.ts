/**
 * Schema migrations, applied in order and tracked with `PRAGMA user_version`. The tables
 * mirror the future Postgres schema: every row carries `tenant_id`.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE task_sequences (
    tenant_id TEXT PRIMARY KEY,
    last_value INTEGER NOT NULL
  );

  CREATE TABLE tasks (
    tenant_id TEXT NOT NULL,
    id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    state TEXT NOT NULL,
    priority TEXT NOT NULL,
    payload TEXT NOT NULL,
    note TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, id)
  );
  CREATE INDEX tasks_by_state ON tasks (tenant_id, state, created_at);

  CREATE TABLE task_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    at TEXT NOT NULL,
    from_state TEXT,
    to_state TEXT NOT NULL,
    note TEXT
  );
  CREATE INDEX task_events_by_task ON task_events (tenant_id, task_id, seq);
  `,
  `
  CREATE TABLE projects (
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    location TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, project_id)
  );
  `,
];
