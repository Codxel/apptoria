/**
 * Schema migrations, applied in order and tracked with `PRAGMA user_version`. The tables
 * mirror the future Postgres schema: every row carries `tenant_id`. Migrations are additive, so an
 * older build keeps working against a newer schema it knows; see docs/design/milestone-3.md 3.1
 * for the meaning of the milestone 3 columns (leases, runners, spend, publications) and
 * docs/design/milestone-4.md 3.1 for migration 4 (a data statement only).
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
  `
  ALTER TABLE tasks ADD COLUMN dispatch TEXT NOT NULL DEFAULT 'manual';
  ALTER TABLE tasks ADD COLUMN not_before TEXT;
  ALTER TABLE tasks ADD COLUMN wait_reason TEXT;
  ALTER TABLE tasks ADD COLUMN abandon_count INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX tasks_runnable ON tasks (tenant_id, dispatch, state);

  CREATE TABLE task_leases (
    lease_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL,
    runner_id TEXT,
    host TEXT NOT NULL,
    pid INTEGER,
    state_at_claim TEXT NOT NULL,
    claimed_at TEXT NOT NULL,
    heartbeat_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    request TEXT,
    requested_at TEXT,
    released_at TEXT,
    outcome TEXT,
    outcome_note TEXT
  );
  CREATE UNIQUE INDEX task_leases_live ON task_leases (tenant_id, task_id) WHERE released_at IS NULL;
  CREATE INDEX task_leases_by_task ON task_leases (tenant_id, task_id, claimed_at);

  CREATE TABLE runners (
    runner_id TEXT PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    host TEXT NOT NULL,
    pid INTEGER NOT NULL,
    build TEXT NOT NULL,
    slots INTEGER NOT NULL,
    started_at TEXT NOT NULL,
    heartbeat_at TEXT NOT NULL,
    status_note TEXT,
    stop_request TEXT,
    stopped_at TEXT,
    stop_reason TEXT
  );

  CREATE TABLE spend (
    tenant_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    machine TEXT NOT NULL,
    step TEXT NOT NULL,
    provider TEXT,
    model TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    cost_usd REAL NOT NULL,
    input_tokens INTEGER NOT NULL,
    output_tokens INTEGER NOT NULL,
    cache_read_tokens INTEGER NOT NULL,
    cache_creation_tokens INTEGER NOT NULL,
    result TEXT NOT NULL,
    PRIMARY KEY (tenant_id, task_id, machine, started_at)
  );
  CREATE INDEX spend_by_time ON spend (tenant_id, finished_at);

  CREATE TABLE publications (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    tenant_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    remote_name TEXT NOT NULL,
    remote_url TEXT NOT NULL,
    ref TEXT NOT NULL,
    sha TEXT NOT NULL,
    at TEXT NOT NULL,
    by TEXT NOT NULL,
    result TEXT NOT NULL
  );

  CREATE TABLE factory_meta (
    tenant_id TEXT NOT NULL,
    key TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (tenant_id, key)
  );
  `,
  // Migration 4 (docs/design/milestone-4.md 3.1): from milestone 4 `risk` has a handler, so the
  // runner would classify and could merge a task that milestone 3 parked there for the Operator.
  // Those tasks stay with the Operator: approve, reject, or resume them by hand.
  `
  UPDATE tasks SET dispatch = 'manual' WHERE state = 'risk';
  `,
];
