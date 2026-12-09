/**
 * Schema migrations, applied in order and tracked with `PRAGMA user_version`. The tables
 * mirror the future Postgres schema: every row carries `tenant_id`. Migrations are additive, so an
 * older build keeps working against a newer schema it knows; see docs/design/milestone-3.md 3.1
 * for the meaning of the milestone 3 columns (leases, runners, spend, publications) and
 * docs/design/milestone-4.md 3.1 for migration 4 (a data statement only), and
 * docs/design/milestone-5.md 3.1 for migration 5 (three new tables, nothing else changes), and
 * docs/design/milestone-6.md 3.1 for migration 6 (the previews table).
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
  // Migration 5 (docs/design/milestone-5.md 3.1): failure records, proposed brain entries, and
  // intake items. Additive. `failure_records.payload` holds the whole record as JSON (the grouped
  // denials and the step result have no column of their own). The run folder stays the truth for the first two, which can be
  // rebuilt from it; no task is touched (merged and learning were pass-through states).
  `
  CREATE TABLE failure_records (
    tenant_id TEXT NOT NULL,
    id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    step TEXT,
    machine TEXT,
    cause TEXT,
    tool TEXT,
    rule_id TEXT,
    signature TEXT NOT NULL,
    class TEXT NOT NULL,
    class_rule TEXT NOT NULL,
    summary TEXT NOT NULL,
    learned_by TEXT,
    lesson_path TEXT,
    payload TEXT NOT NULL,
    PRIMARY KEY (tenant_id, id)
  );
  CREATE INDEX failure_records_by_signature ON failure_records (tenant_id, signature, at);
  CREATE INDEX failure_records_by_project ON failure_records (tenant_id, project_id, class, at);

  CREATE TABLE brain_entries (
    tenant_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    entry_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    layer TEXT NOT NULL,
    kind TEXT NOT NULL,
    level TEXT NOT NULL,
    status TEXT NOT NULL,
    title TEXT NOT NULL,
    path TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, task_id, entry_id)
  );
  CREATE INDEX brain_entries_pending ON brain_entries (tenant_id, status, project_id);

  CREATE TABLE intake_items (
    tenant_id TEXT NOT NULL,
    source TEXT NOT NULL,
    external_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    received_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, source, external_id)
  );
  `,
  // Migration 6 (docs/design/milestone-6.md 3.1): one table, the live state of previews that
  // the worker, the runner, and the CLI share. Additive; no task is touched (`previewing` had no
  // handler). The every_n_tasks counter lives in `factory_meta`.
  `
  CREATE TABLE previews (
    tenant_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    preview_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    unit_id TEXT NOT NULL,
    increment_id TEXT NOT NULL,
    commit_sha TEXT NOT NULL,
    base_sha TEXT NOT NULL,
    trigger TEXT NOT NULL,
    status TEXT NOT NULL,
    desired TEXT NOT NULL,
    reason TEXT,
    detail TEXT,
    port INTEGER,
    url TEXT,
    pid INTEGER,
    runner_id TEXT,
    host TEXT,
    worktree INTEGER NOT NULL DEFAULT 0,
    prepared INTEGER NOT NULL DEFAULT 0,
    notified INTEGER NOT NULL DEFAULT 0,
    failure_recorded INTEGER NOT NULL DEFAULT 0,
    requested_by TEXT NOT NULL,
    requested_at TEXT NOT NULL,
    started_at TEXT,
    stopped_at TEXT,
    removed_at TEXT,
    last_opened_at TEXT,
    expires_at TEXT NOT NULL,
    PRIMARY KEY (tenant_id, task_id, preview_id)
  );
  CREATE INDEX previews_by_status ON previews (tenant_id, status, desired);
  CREATE INDEX previews_by_project ON previews (tenant_id, project_id, requested_at);
  `,
  // Migration 7 (docs/design/milestone-7.md 3.1): one table, who holds which files of a product
  // and the line of tasks that wait. Additive; no task is touched. `seq` is the place in line,
  // set once and never reused.
  `
  CREATE TABLE file_claims (
    tenant_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    project_id TEXT NOT NULL,
    seq INTEGER NOT NULL,
    status TEXT NOT NULL,
    entries TEXT NOT NULL,
    plan_version INTEGER NOT NULL,
    queued_at TEXT NOT NULL,
    turn_at TEXT,
    released_at TEXT,
    release_reason TEXT,
    skipped_by TEXT,
    skipped_at TEXT,
    stale_notified_at TEXT,
    PRIMARY KEY (tenant_id, task_id)
  );
  CREATE INDEX file_claims_open ON file_claims (tenant_id, project_id, status, seq);
  `,
];
