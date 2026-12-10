# ApptorIA milestone 3 design: background runner, parallel tasks, Operator decisions, cost, backup, publish

Base: branch `claude/milestone-3-1796621359` from `main` at `702469c` (milestones 0 to 2 merged). Written after reading `docs/`, `brain/decisions/0001` to `0018`, and the code under `packages/`. Nothing was run, installed, or edited to produce this design, apart from read-only checks of the Node and git versions in the build environment.

Facts verified in the code (load-bearing for the sections below):
- `drive()` (`orchestrator/src/driver.ts`) re-reads the state from the store on every step and dispatches to `HANDLERS`. Handlers are re-entrant (`orchestrator/test/resume.test.ts`), so "resume from the last completed step" is: run `drive` again. No new resume cursor is needed.
- `HANDLERS` has entries for `queued`, `analyzing`, `awaiting_answers`, `plan_ready`, `plan_review`, `building`, `verifying`, `reviewing`, `approving`. `risk` has none.
- `SqliteTaskStore.activeCount` counts every state that is not `queued`, terminal, or in `WAITING_STATES`. `risk` is not in `WAITING_STATES`, so a task parked at `risk` counts as active today. `claimNext` and `activeCount` are used only by their own test.
- `claimNext` moves `queued -> analyzing` itself, and so does `handleQueued`. The two cannot both stay.
- The task lock (`FsRunLog.acquireLock`) is a pid file. It treats any live pid as the holder, so after a reboot a reused pid makes a task look locked forever.
- `openDatabase` already sets `journal_mode = WAL`, `busy_timeout = 5000`, and every write is `BEGIN IMMEDIATE` or one statement. `migrate()` silently accepts a database newer than the build.
- `ensureWorkspace` (`orchestrator/src/context.ts`) returns `run.json`'s workspace without checking that the folder still exists.
- `ResumableScriptRunner` (`cli/src/compose.ts`) keys its script lists by machine only, not by task, so one process cannot run two fake tasks.
- `limits.answerReminderDays` and `answerBlockDays` exist in the config and nothing implements them.
- `writeStepMetas` (`context.ts`) is the only function that writes step metas (intake included). It is the single hook for a spend ledger.
- `AgentRunRequest.signal` exists and the Claude adapter honors it. `killTree` (`adapters/src/process/local-command-runner.ts`) kills a process tree on both platforms.
- `VerdictSchema.changes[].findingId` is optional, so an Operator change request fits the existing fix unit. The round limit is `round % maxApprovalRounds`.
- No task budget can be raised after creation; a task blocked on its budget cannot continue.
- Node here is 22.23 and `node:sqlite` exports `backup`, but `engines` allows 22.13, where it does not exist. `VACUUM INTO` works on every supported version.

Not verified; each has a test or a smoke step that settles it:
- A daemon started with `detached: true, windowsHide: true` through `corepack pnpm apptoria runner start` survives closing the PowerShell window on Windows 11 (test D3 on `windows-latest`, smoke step 4).
- `VACUUM INTO` while two other processes write, on Windows (test B2).
- `git -c core.hooksPath=<empty folder>` disables product hooks on Git for Windows (test G4).
- `GIT_CONFIG_COUNT` environment config (git 2.31 or later) on the Operator's git; `apptoria doctor` reports the version.
- Up to 12 engine processes (3 tasks, 4 reviewers each) sharing one agent config folder; milestone 2 test E6 covered four.
- Whether creating a logon task with `schtasks` needs elevation. For that reason autostart is print-only in this milestone.

Open points for the Operator, with the default this design takes:
1. `apptoria task` queues when a runner is running and runs in the foreground otherwise; `--queue` and `--foreground` force either (6.2).
2. `apptoria approve` merges into the product's local default branch in this milestone, on the Operator's authority, before the risk classifier exists (section 7). Milestone 4 then adds the classifier, the automatic merge, and the hook. Fallback if cut: approve only records the decision and prints the `git merge` command.
3. A factory daily spend cap, `limits.dailyBudgetUsd`, default $30 (section 8).
4. Backups: always local in `.apptoria/backups`, mirrored to `APPTORIA_BACKUP_DIR` when set; keep 7 local and 30 off-machine (section 9).
5. `apptoria publish` pushes only the default branch to a remote that already exists, never creates a GitHub repository, and has no force option (section 10).
6. Autostart at logon is documented and printed by `apptoria runner autostart --print`; the factory never installs it (5.7).
7. Three draft decision records to accept or edit: `0019-background-runner-and-leases.md`, `0020-backup-and-publish-policy.md`, `0021-operator-approval-and-daily-cap.md`.
8. No new dependency of any kind.

---

## 1. Scope

### In
- **Background runner**: a detached local process that claims queued tasks and runs up to `limits.maxConcurrentTasks` (3) at once, one worker process and one worktree per task. `apptoria runner start|stop|status|logs|restart`.
- **Queue with leases** in SQLite: claim, heartbeat, release, stale-lease recovery, a capacity count based on live leases (so `risk` and every human wait take no slot).
- **Restart recovery**: after a crash, a kill, or a reboot, `apptoria runner start` continues every task the runner owned, from the last completed step. A task that dies twice in a row is blocked, not retried forever.
- **Hand-off**: `apptoria task`, `resume`, `answer`, and `plan` give the run to the runner when one is running.
- **Operator decisions**: `apptoria review`, `apptoria approve` (merge into the local default branch), `apptoria reject --comments` (back to the builder).
- **Cost**: spend ledger, `apptoria cost` by task, project, machine, provider, model, and period; daily spend cap; `apptoria resume --add-budget`.
- **Backup**: `apptoria backup` on demand and daily from the runner; verify, retention, and a tested restore into an empty folder.
- **Publish**: `apptoria publish <project>` with git only; `apptoria projects`.
- **Housekeeping in the runner**: answer reminders and the 14-day block from `docs/chain-of-command.md`, log rotation, daily backup.
- Hardening found while designing: pid reuse in the task lock, a guard against a database newer than the build, workspace self-heal, git lock retries, product git hooks disabled for factory-run git.

### Out, with stand-ins
| Deferred | To | Stand-in in M3 |
|---|---|---|
| Risk classifier, automatic merge, `pre-merge-commit` hook | M4 | Every approved task waits at `risk` for `apptoria approve`; `apptoria review` prints "Risk: not classified yet" |
| Rebasing a task branch when `main` moved; waiting on tasks that touch the same files | M4 | A conflicting merge is aborted and the task stays at `risk` with the conflicting files; `apptoria reject --comments` sends it back |
| Brain writer | M5 | `merged` and `learning` get pass-through handlers that record "nothing recorded" and reach `done` |
| Creating the GitHub repository, PRs, branch protection | Phase 2 (`ProjectHost` on GitHub) | The Operator creates an empty repository once and passes `--url` |
| A notification channel | Phase 2 | `notices.jsonl`, the runner log, and a "Waiting for you" block in `apptoria status` |
| OS service or installed autostart | Not planned | `apptoria runner autostart --print` and a page in `docs/operations.md` |
| Automatic retry of `transient` blocks | Later | Unchanged: the Operator resumes (decision 0018) |
| Encrypted or compressed backups | Later | Plain folders; the off-machine folder must be one the Operator trusts |
| Postgres queue | Phase 2 | The `TaskQueue` port is written for `FOR UPDATE SKIP LOCKED` (4.1) |

Kept rules: US English, no em dashes, source labels and provider or model names never in client output (M3 writes no client artifact; every new file is `internal`), one PR, Linux and Windows CI green, Docker image builds and runs `status`. No new package, so the Dockerfile does not change.

---

## 2. Package and file layout

```
packages/core/src/
  ports.ts                 CHANGED  TaskQueue (leases), TaskRunner, RunnerRegistry, CostLedger, Clock,
                                    ProjectPublisher; ProjectRegistry.list; ProjectHost.merge and bundle
  runner.ts                NEW      Lease, LeaseOutcome, WorkerExit, RunnerInfo, RUNNER_DEFAULTS, WORKER_EXIT
  cost.ts                  NEW      SpendEntry, CostQuery, CostRow
  backup.ts                NEW      BackupManifestSchema, BackupFileEntrySchema
  decision.ts              NEW      OperatorDecisionSchema (06-risk/decision.json)
  config.ts                CHANGED  limits.dailyBudgetUsd?, runner?, backup?
  env.ts                   CHANGED  runnerDir, backupsDir, backupTargetDir?
  task.ts                  CHANGED  TaskRecord gains dispatch, notBefore, waitReason (optional)
  verdict.ts               CHANGED  decidedBy adds "operator"
  audit.ts                 CHANGED  RunState.cycleBase?
packages/orchestrator/src/
  driver.ts                CHANGED  DriveOptions.shouldContinue; merged and learning handlers registered
  orchestrator.ts          CHANGED  run(options), approveChange, rejectChange, blockByFactory, addBudget
  context.ts               CHANGED  gate (daily cap), writeStepMetas (ledger), ensureWorkspace self-heal
  budget.ts                CHANGED  dailyGate, toSpendEntry
  handlers/decision.ts     NEW      approve and reject under the task lock
  handlers/closing.ts      NEW      handleMerged, handleLearning (pass-through)
  handlers/approving.ts    CHANGED  parking note; cycleBase in the round limit
  review/summary.ts        NEW      data for `apptoria review`
  runner/runnable.ts       NEW      RUNNABLE_STATES = handler states minus WAITING_STATES
  runner/loop.ts           NEW      runnerTick, runLoop (ports only, fake-clock testable)
  runner/exits.ts          NEW      what to do with a finished, crashed, or expired lease
  runner/housekeeping.ts   NEW      job scheduler (due, one at a time)
  runner/stale-waits.ts    NEW      answer reminder and block
packages/adapters/src/
  sqlite/schema.ts         CHANGED  migration 3
  sqlite/open.ts           CHANGED  newer-schema guard, snapshotTo (VACUUM INTO), integrityCheck
  sqlite/sqlite-task-store.ts        CHANGED  TaskQueue methods, patchTask
  sqlite/sqlite-runner-registry.ts   NEW
  sqlite/sqlite-cost-ledger.ts       NEW
  sqlite/sqlite-project-registry.ts  CHANGED  list, publications
  process/pid.ts           NEW      isAlive, bootTime (moved out of fs-run-log.ts)
  process/detached.ts      NEW      spawnDetached (daemon), openLogFd
  process/child-task-runner.ts       NEW  TaskRunner that spawns `apptoria worker`
  process/in-process-task-runner.ts  NEW  TaskRunner that calls orchestrator.run (tests, a one-slot container)
  fs/fs-run-log.ts         CHANGED  lock file with pid and creation time; boot-time rule
  fs/file-notifier.ts      NEW      Notifier that appends to notices.jsonl; CompositeNotifier
  fs/log-files.ts          NEW      rotate, tail, follow
  fs/pid-lock.ts           NEW      the lock helper, shared by the run log and backups
  backup/fs-backup.ts      NEW      create, verify, prune, mirror, restore
  git/git.ts               CHANGED  retry on lock errors; noHooks option; stderr scrub
  git/local-git-project-host.ts      CHANGED  merge, bundle, restoreBundle
  git/git-remote-publisher.ts        NEW  ProjectPublisher
  git/scrub.ts             NEW      masks tokens and URL credentials
  system/system-clock.ts   NEW
packages/cli/src/
  runner-command.ts        NEW      start, stop, status, logs, restart, autostart --print
  runner-process.ts        NEW      start the daemon and wait until it registers; BUILD_ID
  worker-command.ts        NEW      internal: `apptoria worker T-NNNN --lease <id>`
  lease.ts                 NEW      LeaseKeeper, withLease, continueRun
  review-command.ts        NEW
  decision-command.ts      NEW      approve, reject
  cost-command.ts          NEW
  backup-command.ts        NEW      create, --list, --verify, restore
  publish-command.ts       NEW      publish, projects
  run.ts task-command.ts answer-command.ts plan-command.ts status.ts hints.ts compose.ts doctor.ts   CHANGED
docs/operations.md         NEW      runner, logs, backup and restore, publish, autostart, updating
docs/design/milestone-3.md NEW      this file
brain/decisions/0019..0021 NEW      drafts
examples/fake-run/README.md (Runner section)  NEW  three tasks, two products, fake engine
.env.example               CHANGED  APPTORIA_BACKUP_DIR, GITHUB_TOKEN, APPTORIA_DAILY_BUDGET_USD
```

Everything the runner writes, under `<APPTORIA_HOME>` (default `.apptoria/`):

```
runner/
  runner.json        information for humans: runner id, pid, start time, build, log path (the database is the truth)
  runner.log         the supervisor's log, one line per event; rotated at 5 MB, three old files kept
  tasks/T-NNNN.log   stdout and stderr of that task's workers, appended
  notices.jsonl      one line per notice: { at, taskId, level, message }
backups/
  .lock              one backup at a time
  20261207-031500Z/  manifest.json  files.jsonl  factory.db  runs/  projects/<projectId>.bundle
tmp/no-hooks/        empty folder used as core.hooksPath for factory-run git
```

---

## 3. Schemas and migration

### 3.1 Migration 3 (`adapters/src/sqlite/schema.ts`, additive)

```sql
ALTER TABLE tasks ADD COLUMN dispatch TEXT NOT NULL DEFAULT 'manual';   -- 'manual' | 'runner'
ALTER TABLE tasks ADD COLUMN not_before TEXT;                            -- the runner skips the task until then
ALTER TABLE tasks ADD COLUMN wait_reason TEXT;                           -- why not_before is set
ALTER TABLE tasks ADD COLUMN abandon_count INTEGER NOT NULL DEFAULT 0;   -- consecutive runs with no clean exit
CREATE INDEX tasks_runnable ON tasks (tenant_id, dispatch, state);

CREATE TABLE task_leases (
  lease_id TEXT PRIMARY KEY,            -- 128 random bits, hex
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  owner_kind TEXT NOT NULL,             -- 'runner' | 'cli'
  runner_id TEXT,
  host TEXT NOT NULL,
  pid INTEGER,                          -- the process doing the work; set when the worker adopts the lease
  state_at_claim TEXT NOT NULL,
  claimed_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  request TEXT,                         -- NULL | 'yield' | 'kill'
  requested_at TEXT,
  released_at TEXT,
  outcome TEXT,                         -- settled | yielded | stopped | locked | crashed | expired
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
  status_note TEXT,                     -- for example "paused: daily cap"
  stop_request TEXT,                    -- NULL | 'drain' | 'now'
  stopped_at TEXT,
  stop_reason TEXT
);

CREATE TABLE spend (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  machine TEXT NOT NULL,
  step TEXT NOT NULL,
  provider TEXT,                        -- NULL for milestone 1 metas
  model TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT NOT NULL,
  cost_usd REAL NOT NULL,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
  cache_read_tokens INTEGER NOT NULL, cache_creation_tokens INTEGER NOT NULL,
  result TEXT NOT NULL,
  PRIMARY KEY (tenant_id, task_id, machine, started_at)
);
CREATE INDEX spend_by_time ON spend (tenant_id, finished_at);

CREATE TABLE publications (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id TEXT NOT NULL, project_id TEXT NOT NULL,
  remote_name TEXT NOT NULL, remote_url TEXT NOT NULL,   -- credentials never stored; URL masked
  ref TEXT NOT NULL, sha TEXT NOT NULL,
  at TEXT NOT NULL, by TEXT NOT NULL, result TEXT NOT NULL  -- pushed | up_to_date | rejected | failed
);

CREATE TABLE factory_meta (tenant_id TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL,
  PRIMARY KEY (tenant_id, key));       -- 'spend_backfilled'
```

All times are `toISOString()` UTC, so string comparison is time comparison. Every table carries `tenant_id` (the `runners` row names the tenant it serves). The partial unique index, the lease columns, and the `spend` table map one to one to Postgres (`NUMERIC` for money).

Existing tasks get `dispatch = 'manual'`: the runner never touches a task the Operator did not hand to it, so tasks left over from milestones 1 and 2 are not resumed by surprise.

`migrate()` gains a guard: `user_version > MIGRATIONS.length` throws "This database was written by a newer factory build. Update and rebuild the factory."

### 3.2 Core types (`core/runner.ts`)

```ts
export type Lease = {
  leaseId: string; tenantId: string; taskId: string;
  ownerKind: "runner" | "cli"; runnerId?: string; host: string; pid?: number;
  stateAtClaim: TaskState; claimedAt: string; heartbeatAt: string; expiresAt: string;
  request?: "yield" | "kill";
};
export type LeaseOutcome = "settled" | "yielded" | "stopped" | "locked" | "crashed" | "expired";
export const RUNNER_DEFAULTS = { pollMs: 2000, leaseSeconds: 90, heartbeatSeconds: 20,
  runnerHeartbeatSeconds: 5, runnerDeadSeconds: 20, maxAbandons: 2, killGraceSeconds: 10 };
/** Exit codes of `apptoria worker`. */
export const WORKER_EXIT = { settled: 0, crashed: 1, yielded: 10, locked: 11, leaseInvalid: 12 };
```

### 3.3 Config and environment
- `limits.dailyBudgetUsd?: number` (positive). `APPTORIA_DAILY_BUDGET_USD` overrides it; `0` or `off` disables the cap.
- `runner?: { pollMs?, leaseSeconds?, maxAbandons? }` and `backup?: { keep?: number (default 7), keepOffMachine?: number (default 30), intervalHours?: number (default 24) }`, both optional strict objects. `factory.config.ts` sets `dailyBudgetUsd: 30` and nothing else new.
- `RuntimeEnv`: `runnerDir` (`<home>/runner`), `backupsDir` (`<home>/backups`), `backupTargetDir?` (`APPTORIA_BACKUP_DIR`, absolute after `~` expansion).
- `GITHUB_TOKEN` is not part of `RuntimeEnv`. `publish-command.ts` reads it from `io.env` at the moment of the push.

### 3.4 Run folder and other additive changes
- `06-risk/decision.json` and `06-risk/decisions.jsonl` (`OperatorDecisionSchema`): `{ schemaVersion: 1, taskId, decision: "approved" | "changes_requested", decidedBy, role: "operator", decidedAt, headSha, comments?, risk: null, merge?: { baseBranch, mergeSha, strategy: "merge_commit" } }`. `risk` is filled by milestone 4.
- An Operator change request is `05-approve/verdict-<N+1>.json` with `decidedBy: "operator"`, `decision: "changes_requested"`, and one change per paragraph of the comments (no `findingId`).
- `RunState.cycleBase?: number`: the round the current approval cycle started after. The limit becomes `(round - cycleBase) % maxApprovalRounds === 0`. Undefined means 0, which is today's behavior.
- `TaskRecord`: `dispatch?`, `notBefore?`, `waitReason?`.
- The `risk` parking note becomes `Approved in round N. Ready for your review (risk classification arrives in milestone 4). Branch <branch>`.
- The task lock file holds `{"pid":1234,"createdAt":"..."}`; a bare number (older builds) still parses.

---

## 4. Ports and adapters

### 4.1 `TaskQueue` (replaces the milestone 0 shape)

```ts
export type ClaimOwner = { kind: "runner" | "cli"; runnerId?: string; host: string; pid?: number };
export type Claim = { lease: Lease; record: TaskRecord };

export interface TaskQueue {
  /** Hands the task to the runner (dispatch = runner) and clears notBefore. */
  enqueue(tenantId: string, taskId: string): Promise<void>;
  /** Takes the task back from the runner (dispatch = manual). */
  hold(tenantId: string, taskId: string): Promise<void>;
  /** Keeps the task out of the queue until a time, with the reason shown in status. */
  defer(tenantId: string, taskId: string, notBefore: string, reason: string): Promise<void>;
  /**
   * In one transaction: if fewer than maxActive leases are live, lease the first task with
   * dispatch = runner, a state in runnableStates, no live lease, and notBefore not in the future
   * (urgent first, then oldest). Does not change the task state.
   */
  claimNext(input: { tenantId: string; owner: ClaimOwner; leaseMs: number;
    runnableStates: readonly TaskState[]; maxActive: number }): Promise<Claim | undefined>;
  /** Leases one named task for a foreground run. Capacity is not checked: the Operator asked. */
  claimTask(input: { tenantId: string; taskId: string; owner: ClaimOwner; leaseMs: number }):
    Promise<Claim | { refused: "leased"; lease: Lease } | { refused: "not_found" }>;
  /** The working process records its pid on the lease. False when the lease is gone. */
  adopt(leaseId: string, pid: number): Promise<boolean>;
  /** Extends the lease. alive is false when it was released or reaped. */
  heartbeat(leaseId: string, leaseMs: number): Promise<{ alive: boolean; request?: "yield" | "kill" }>;
  /** Asks the holder to stop at the next step boundary (yield) or at once (kill). */
  request(tenantId: string, taskId: string, request: "yield" | "kill"): Promise<Lease | undefined>;
  /** Ends a lease. crashed and expired add one to abandon_count; settled resets it. Idempotent. */
  release(leaseId: string, outcome: LeaseOutcome, note?: string): Promise<{ abandonCount: number }>;
  /** Ends every live lease the predicate calls dead and returns them with the new abandon count. */
  reap(tenantId: string, isDead: (lease: Lease) => boolean): Promise<(Lease & { abandonCount: number })[]>;
  liveLeases(tenantId: string): Promise<Lease[]>;
  /** Number of live leases: the only definition of "active". */
  activeCount(tenantId: string): Promise<number>;
}
```

`SqliteTaskStore` implements it; every method is one `BEGIN IMMEDIATE` transaction. The Postgres adapter uses the same columns with `SELECT ... FOR UPDATE SKIP LOCKED` in `claimNext` and the capacity count in the same transaction (or an advisory lock per tenant).

`RUNNABLE_STATES` (`orchestrator/src/runner/runnable.ts`) is computed as the keys of `HANDLERS` minus `WAITING_STATES`: today `queued, analyzing, plan_ready, building, verifying, reviewing, approving, merged, learning`. A test fails when a state has a handler and is in neither set, so milestone 4 adding a `risk` handler makes `risk` runnable with no other change.

`TaskStore` gains `patchTask(tenantId, id, patch: { budgetUsd?: number })` for `--add-budget`. `ProjectRegistry` gains `list(tenantId)`.

### 4.2 `TaskRunner` (the `Runner` interface of architecture 8.1)

```ts
export type WorkerExit = { kind: "settled" | "yielded" | "locked" | "lease_invalid" } |
  { kind: "crashed"; detail: string };
export interface RunningTask { readonly pid?: number; readonly exit: Promise<WorkerExit>; kill(): Promise<void>; }
export interface TaskRunner { start(claim: Claim): RunningTask; }
```

- `ChildProcessTaskRunner` (phase 1): spawns `process.execPath [...process.execArgv] <main.js> worker <taskId> --lease <leaseId>` with `cwd` the factory folder, `windowsHide: true`, `detached` on POSIX only (so `killTree` reaches the group), stdin ignored, stdout and stderr appended to `runner/tasks/<taskId>.log`. `exit` maps the exit code through `WORKER_EXIT`; a signal or any other code is `crashed`. `kill()` is `killTree(pid)`.
- `InProcessTaskRunner`: calls `orchestrator.run` with the same lease keeper. Used by loop tests and usable by a one-slot container worker.

### 4.3 `RunnerRegistry`

```ts
export type RunnerInfo = { runnerId: string; tenantId: string; host: string; pid: number; build: string;
  slots: number; startedAt: string; heartbeatAt: string; statusNote?: string;
  stopRequest?: "drain" | "now"; stoppedAt?: string };
export interface RunnerRegistry {
  /** Registers a runner unless a live one exists for the tenant; returns the live one instead. */
  register(input: Omit<RunnerInfo, "heartbeatAt" | "startedAt">, isDead: (r: RunnerInfo) => boolean):
    Promise<{ registered: true; runner: RunnerInfo } | { registered: false; live: RunnerInfo }>;
  heartbeat(runnerId: string, statusNote?: string): Promise<{ stopRequest?: "drain" | "now" }>;
  requestStop(tenantId: string, mode: "drain" | "now"): Promise<RunnerInfo | undefined>;
  markStopped(runnerId: string, reason: string): Promise<void>;
  live(tenantId: string, isDead: (r: RunnerInfo) => boolean): Promise<RunnerInfo | undefined>;
}
```

A runner is dead when `stoppedAt` is set, or its heartbeat is older than `runnerDeadSeconds`, or it is on this host and its pid is gone or it registered before this boot. Phase 1 allows one live runner per tenant; phase 2 lifts that by passing a predicate that never refuses.

### 4.4 `CostLedger`, `Clock`, `ProjectPublisher`, and `ProjectHost` additions

```ts
export interface CostLedger {
  /** Inserts entries, ignoring ones already present. */
  record(entries: SpendEntry[]): Promise<void>;
  total(q: { tenantId: string; since?: string; until?: string; projectId?: string; taskId?: string }): Promise<number>;
  summarize(q: CostQuery): Promise<CostRow[]>;   // group by task | project | machine | provider | model | day | month
}
export interface Clock { now(): Date; sleep(ms: number): Promise<void>; startOfLocalDay(d: Date): Date; }

// ProjectHost
merge(project: Project, input: { branch: string; expectedHeadSha: string; message: string }):
  Promise<{ status: "merged"; mergeSha: string } | { status: "already_merged"; mergeSha: string } |
          { status: "refused"; reason: "dirty" | "branch_moved" | "conflict"; detail: string }>;
bundle(project: Project, file: string): Promise<{ refs: number; headSha: string; dirty: boolean }>;

export interface ProjectPublisher {
  inspect(project: Project, remote: string): Promise<{ url?: string; defaultBranch: string; headSha: string }>;
  push(project: Project, input: { remote: string; refs: string[]; token?: string; dryRun: boolean }):
    Promise<{ ref: string; result: "pushed" | "up_to_date" | "rejected" | "failed"; detail?: string }[]>;
}
```

`merge` maps to a PR merge on a GitHub host; `bundle` and `ProjectPublisher` are local-phase tools (on GitHub the product is already off the machine).

### 4.5 Notifier
`FileNotifier` appends `{ at, taskId, level, message }` to `runner/notices.jsonl`. `CompositeNotifier` fans out. A worker uses file plus terminal (the terminal is its log file); foreground commands keep `TerminalNotifier`. `compose()` takes `options.notifier`.

---

## 5. The runner

### 5.1 Processes

```
apptoria runner start                 exits after the daemon registers
  └─ daemon: apptoria runner start --foreground     detached, hidden, stdio to runner/runner.log
       ├─ apptoria worker T-0005 --lease ...         one per running task, log in runner/tasks/T-0005.log
       │    └─ engine processes, git, verification commands
       ├─ apptoria worker T-0006 --lease ...
       └─ apptoria backup --scheduled                at most one housekeeping child at a time
```

- The daemon is the supervisor: it claims, spawns, watches, and cleans up. It never runs an agent itself.
- A worker is the existing foreground path (`orchestrator.run`) plus a lease keeper. It loads `.env` itself, as every CLI process does, so a rotated key takes effect on the next worker without restarting the runner.
- The worker owns its lease: it heartbeats it and releases it. This is the rule "the process doing the work proves it is alive", and it is exactly what a phase 2 container worker does (claim, heartbeat, drive, release in one process). The phase 1 supervisor only adds process supervision on top.

One process per task follows architecture section 6, isolates a crash to one task, and lets a task be killed as a tree. The loop itself (`runner/loop.ts`) knows only ports, so the same loop runs with `InProcessTaskRunner` in tests and in a container.

### 5.2 `drive` change
`drive(d, ref, options?: { shouldContinue?: (record: TaskRecord) => boolean | Promise<boolean> })`. Before each handler dispatch the driver calls `shouldContinue` with the fresh record; `false` returns the record at once. Uses: yield at a step boundary (runner stop), stop after a lost lease, and "handle only the human wait, then hand off" (6.2). `Orchestrator.run(tenantId, taskId, options?)` passes it through.

### 5.3 Lease keeper (`cli/src/lease.ts`)
`LeaseKeeper` wraps a lease in the working process: `adopt(pid)` at start, `heartbeat` every `heartbeatSeconds`, and three reactions:
- `alive: false` (released or reaped elsewhere): set `stop`, so `shouldContinue` returns false at the next boundary. The task lock still prevents a second process from running the task meanwhile.
- `request: "yield"`: set `stop`.
- `request: "kill"`: print one line, release as `stopped`, `killTree(process.pid)`.
`withLease(app, taskId, fn)` is the foreground form: `claimTask`, run, release `settled` in `finally`.

### 5.4 Worker (`apptoria worker T-NNNN --lease <id>`, internal, not in the help)
1. `setup(io, interactive = false)` with the composite notifier.
2. `adopt`; a missing lease exits `leaseInvalid` (12).
3. `orchestrator.run(tenant, id, { shouldContinue: () => !keeper.stop })`.
4. `TaskLockedError`: release `locked`, exit 11. Normal return: release `settled` (or `yielded` when `keeper.stop` ended it in a runnable state), exit 0 or 10. Any other error: print it, exit 1 without releasing; the supervisor releases it as `crashed` with the last log line as the note.

### 5.5 Loop (`runnerTick`, one iteration; `runLoop` repeats it every `pollMs`)

Inputs: `TaskQueue`, `TaskStore`, `RunnerRegistry`, `TaskRunner`, `CostLedger`, `Notifier`, `Clock`, `Orchestrator` (for `blockByFactory`), config, housekeeping jobs, and a `running: Map<leaseId, RunningTask>`.

1. **Runner heartbeat** and read `stopRequest`. If the time since the last tick is more than `leaseSeconds / 2` (sleep, a stalled machine), skip step 3 for this tick so workers can heartbeat first.
2. **Collect exits** of workers that finished since the last tick (`exits.ts`):
   - Release the lease if it is still live (`crashed` for a crash).
   - `settled`: read the record. Waiting state, `risk`, `done`, or `cancelled`: send one notice with the next command (the same text as `nextStepHints`). `blocked` is already notified by `block()`. Still runnable (the daily cap deferred it): nothing.
   - `yielded`, `stopped`: nothing; the task stays with the runner.
   - `locked`: `defer` 60 seconds ("another process holds the task lock").
   - `crashed`: if `abandonCount >= maxAbandons`, `orchestrator.blockByFactory(...)` with the note `The run stopped unexpectedly N times in a row while <state>: <last log line>. See runner/tasks/T-NNNN.log, then resume.`; otherwise `defer` for `60 s x abandonCount`.
3. **Reap** leases that are dead (5.6), treat each as `crashed` above with outcome `expired`. A reaped lease that belongs to one of this runner's own live workers means the worker stalled: kill it first.
4. **Requests**: a lease of one of its workers with `request = 'kill'` for longer than `killGraceSeconds` and a live child: `kill()`, release `stopped`.
5. **Stop handling**: `now` kills every worker, releases `stopped`, marks the runner stopped, and exits. `drain` sets `yield` on every lease it runs, claims nothing, and exits when `running` is empty.
6. **Claim** while a slot is free and the daily cap allows: `claimNext(...)`, start one worker. One claim per tick, so starts are staggered by `pollMs` (this keeps two `git worktree add` calls for the same product apart). When the cap is reached the runner sets `statusNote = "paused: daily cap $X of $Y, resumes <local midnight>"` and logs it once.
7. **Housekeeping**: start at most one due job when nothing else of that kind runs (5.8).
8. `--once` mode (tests, CI, the fake smoke): exit when nothing is running and `claimNext` returned nothing.

### 5.6 When a lease is dead
- Same host: its pid is gone; or it was claimed before this boot (`claimedAt < now - os.uptime()`), which covers pid reuse after a restart; or `pid` was never adopted and the lease is older than 30 seconds; or it expired more than 10 minutes ago.
- Another host (phase 2): `expiresAt < now`.

On the same host a live pid with a late heartbeat is not reaped by time alone for 10 minutes. This keeps a laptop that slept from having its own running tasks declared dead on wake.

### 5.7 Lifecycle

| Action | What happens |
|---|---|
| `runner start` | If a live runner exists: print it, exit 0. Otherwise create `runner/`, rotate `runner.log` if over 5 MB, spawn the daemon with `spawnDetached` (`detached: true`, `windowsHide: true`, stdin ignored, stdout and stderr to `runner.log`, `unref()`), poll the registry for up to 10 seconds, print `Runner started (pid N). Log: <path>`. If it never registers: print the last 20 log lines, exit 1 |
| Daemon start | `register` (a race between two starts is settled by the transaction; the loser logs and exits 0), write `runner.json`, backfill the spend ledger once, run recovery (the first tick's reap), then loop |
| Restart recovery | Leases of the dead runner are reaped on the first tick; their tasks are still `dispatch = runner` and in a runnable state, so they are claimed again and `drive` continues from the stored state and `run.json`. A step that was running is run again; finished steps are not |
| `runner stop` | `requestStop('drain')`: each worker stops after its current step (an agent run or a verification), nothing is lost. Waits up to `--wait` seconds (default 600), printing which tasks are still finishing |
| `runner stop --now` | Kills the workers. The step in flight is lost and its spend with it; the tasks continue on the next start. Not counted as an abandon |
| `runner status` | Live or not, pid, start time, slots in use, each running task with its state and time, queue length, deferred tasks with reasons, daily spend against the cap, last backup, and a build line (below) |
| `runner logs` | Last lines of `runner.log`; `--task T-NNNN` for a task log; `--notices`; `--follow` |
| `runner restart` | `stop`, then `start` |
| Factory updated | The daemon records `BUILD_ID` (version plus the mtime of `packages/cli/dist/main.js` at its start). `runner status` and `apptoria status` print `The runner is running an older build. Restart it: ... runner restart` when it differs. `docs/operations.md`: stop the runner before `git pull` and `pnpm build` |
| Terminal closed | Nothing: the daemon has its own hidden console and no handle on the terminal |
| Log off, shutdown, sleep | Log off and shutdown end the daemon (it is a normal user process); sleep pauses it. After the next `runner start` (or wake) work continues. Nothing starts by itself |
| Autostart | `apptoria runner autostart --print` prints, for this install, a two-line `.cmd` file and the Startup folder path where the Operator may place it (and a `systemd --user` unit on Linux). The factory writes nothing outside its folder |
| Container (phase 2) | `apptoria runner start --foreground` is the container command; `--slots N` overrides the config. The default image command stays `status` |

### 5.8 Housekeeping jobs (`runner/housekeeping.ts`)
| Job | Due | What it does |
|---|---|---|
| Daily backup | Newest complete backup older than `backup.intervalHours` | Child process `apptoria backup --scheduled`; result in the runner log; a failure is a `warn` notice |
| Stale waits | Hourly | For each `awaiting_answers` task: older than `answerReminderDays` and no `answer reminder` notice event yet: a notice plus a `notice` event in `events.jsonl`. Older than `answerBlockDays`: `blockByFactory` ("Questionnaire unanswered for 14 days") |
| Log rotation | Hourly | `runner.log` over 5 MB; task logs of terminal tasks older than 30 days are deleted |

---

## 6. CLI

### 6.1 Commands, flags, exit codes

| Command | Flags | Exit codes |
|---|---|---|
| `runner start` | `--foreground` (run the loop here), `--once`, `--slots <n>` | 0 running (started or already), 1 failed to start |
| `runner stop` | `--now`, `--wait <seconds>` | 0 stopped or not running, 1 still running after the wait |
| `runner status` | `--json` | 0 running, 4 not running |
| `runner logs` | `--task T-NNNN`, `--notices`, `--lines <n>` (default 40), `--follow` | 0 |
| `runner restart` | as `stop` and `start` | as `start` |
| `runner autostart` | `--print` (required) | 0 |
| `task "<text>" --repo <path>` | existing flags, plus `--queue`, `--foreground`, `--priority low\|normal\|urgent` | queued: 0; foreground: as today (0, 2, 3) |
| `resume T-NNNN` | existing flags, plus `--foreground`, `--add-budget <usd>` | handed off: 0; foreground: as today |
| `answer`, `plan` | existing flags, plus `--foreground` | as above |
| `cancel T-NNNN` | none | 0 cancelled, 1 could not stop the running worker in 30 seconds |
| `review T-NNNN` | `--diff`, `--json` | 0 |
| `approve T-NNNN` | `--comments "<text>"`, `--comments-file <path>` | 0 merged, 2 refused (task unchanged), 1 usage |
| `reject T-NNNN` | `--comments "<text>"` or `--comments-file <path>` (one is required), `--foreground` | 0 sent back (then as a hand-off or a foreground run), 1 usage |
| `cost [T-NNNN]` | `--by task\|project\|machine\|provider\|model\|day\|month`, `--project <id>`, `--period today\|week\|month\|all`, `--since <date>`, `--until <date>`, `--json`, `--rebuild` | 0 |
| `backup` | `--to <dir>`, `--no-mirror`, `--list`, `--verify <id>`, `--scheduled` | 0 complete, 2 partial, 1 failed |
| `backup restore <id\|path>` | `--into <empty folder>` (required), `--keep-locations` | 0, 1 |
| `projects` | `--json` | 0 |
| `publish <project>` | `--remote <name>` (default `origin`), `--url <https or ssh url>`, `--branch <name>` (repeatable, extra branches), `--tags`, `--dry-run`, `--yes` | 0 pushed, up to date, or dry run; 2 the remote refused; 1 usage or preflight |
| `worker T-NNNN --lease <id>` | internal | `WORKER_EXIT` |

`EXIT` gains `notRunning: 4`. The help text, `nextStepHints` (`risk`: `review`, then `approve` or `reject`), and the README list the new commands.

### 6.2 Who continues a run (`continueRun` in `lease.ts`)
One rule for `task`, `resume`, `answer`, `plan --approve`, `reject`, and the tail of `approve`:

1. `--foreground`, or no live runner: `withLease` and run here, as today. The lease makes the run count toward capacity, so the runner starts fewer tasks meanwhile. If the task has a live lease: `T-NNNN is running in the runner since <time>. See: ... runner logs --task T-NNNN`, exit 1.
2. Otherwise: `queue.enqueue`, print `T-NNNN is queued for the runner (N of 3 slots in use)`, exit 0.
3. `--queue` with no live runner: enqueue and print `The runner is not running. Start it with: ... runner start`.

Human waits stay with the human: `resume` on `awaiting_answers` or `plan_review` in a terminal runs `orchestrator.run` with `shouldContinue: (r) => WAITING_STATES.has(r.state)` under the task lock and no lease (a wait takes no slot), so the questions are asked here and the drive returns as soon as the task is runnable; then rule 1 or 2 applies. A foreground run that the Operator interrupts stays `manual`, so the runner does not pick it up.

`cancel` on a task with a live lease: `queue.request(kill)`, wait up to 30 seconds for the release, then the existing cancel under the task lock.

### 6.3 `apptoria status`
New header lines: `Runner: running (pid 4312, 2 of 3 slots, since 09:14)` or `Runner: not running. Start it with: ...`; `Today: $3.20 of $30.00`; `Last backup: 2026-12-07 03:15 (complete)` or a warning when older than 48 hours. Per task: `[running]`, `[queued for the runner]`, or `[waits until 00:00: daily spend cap]`. A closing block `Waiting for you (N)` lists every task in `awaiting_answers`, `plan_review`, `risk`, or `blocked` with its next command. `status T-NNNN` adds the lease history (last three) and `abandon_count` when above zero.

`apptoria doctor` adds: git version (2.31 or later for token publishing), the runner state and build, the backup target (exists, writable), and a warning when `APPTORIA_HOME` is on a network path (WAL needs a local disk).

---

## 7. Operator decisions: review, approve, reject

`apptoria review T-NNNN` (read-only, no lease, no cost): task and goal from the spec; branch, base, and head; diff summary from `ProjectHost.diff` (files, additions, deletions), the full patch with `--diff`; every review round with finding counts; verdicts; backlog count; spend; `Risk: not classified yet (milestone 4). It needs your approval.`; the commands to inspect the branch by hand and the two decision commands.

`apptoria approve T-NNNN` (`orchestrator.approveChange`, under the task lock):
1. State must be `risk` or `human_review`. The latest verdict must be `approve` and its `headSha` must equal the branch tip (`branch_moved` otherwise); the worktree must be clean.
2. Write `06-risk/decision.json` (decision, who, when, head).
3. `host.merge(...)` with the message `Merge T-NNNN: <title>`:
   - Default branch checked out in the product's main working tree: that tree must have no modified tracked files (`dirty` otherwise); `git merge --no-ff --no-edit` there.
   - Default branch not checked out anywhere: a temporary worktree under `.apptoria/worktrees/<tenant>/<project>/_merge`, merge there, remove it.
   - Conflict: `git merge --abort`, return `conflict` with the files.
   - Always a merge commit (audit trail, and the milestone 4 hook fires on true merges). Product hooks are disabled (section 12).
4. `refused`: the task stays where it was, the note gets the reason, exit 2. Nothing else changed.
5. `merged` or `already_merged` (a rerun after a crash: the default branch already contains the head): record `merge` in the decision, move `risk -> human_review -> merged`, remove the worktree, delete the task branch with `git branch -d` (refuses unless merged).
6. `continueRun`: `merged -> learning -> done` through the pass-through handlers. `handleLearning` writes a `notice` event "Brain writer arrives in milestone 5; nothing recorded".

`apptoria reject T-NNNN --comments "<text>"` (`orchestrator.rejectChange`): state `risk` or `human_review`; write the decision (`changes_requested`); write `verdict-<N+1>.json` by `operator` with the comments as changes; set `reviewRound = N+1`, `fixRound = N+1`, `attempt = 1`, `cycleBase = N+1`; move `risk -> human_review -> building`; `continueRun`. The builder runs fix unit `R<N+1>`, then review round `N+2` runs all applicable reviewers fresh (the existing code already does this when the previous round has no reviews or bundle), and the approver sees the Operator's verdict among the previous verdicts. To discard the work instead, the command is `cancel`.

Milestone 4 keeps both commands and both code paths: it adds the classifier before the wait, the automatic path for low risk, and `risk` in the decision record.

---

## 8. Cost controls

- **Ledger**: `writeStepMetas` calls `ledger.record` after the meta files are written. Meta files stay the truth; a ledger write failure is logged and never fails the step. `apptoria cost --rebuild` and the first runner start rescan `runs/*/**/meta*.json` (`INSERT OR IGNORE`).
- **`apptoria cost`**: default view is today, the last 7 days, the month, and all time, then the top tasks. `--by` groups; `--period`, `--since`, `--until`, `--project` filter. `cost T-NNNN` prints the task's budget, spend by machine, and each step with model, tokens, cost, and result. A milestone 1 meta with no provider shows `(not recorded)`. All of it is internal output for the Operator.
- **Per-task budget**: unchanged gate. New: `resume T-NNNN --add-budget 3` (`orchestrator.addBudget`: `patchTask`, rewrite `task.json` and `cost.json`, a `notice` event naming who raised it and by how much), then the normal unblock.
- **Daily cap** (`limits.dailyBudgetUsd`): spend since local midnight from the ledger.
  - In `gate()`, before every agent step: at or over the cap, the task is not blocked. `queue.defer(task, next local midnight, "Daily spend cap reached: $X of $Y")`, one notice, and the handler parks. A runner task continues by itself after midnight; a foreground task prints the reason and the Operator resumes it or raises the cap.
  - The step cap becomes `min(machine cap, task remainder, daily remainder)`.
  - In the loop: no new claim while over the cap.
  - It is a soft cap: steps already running finish, so the overshoot is bounded by the caps of the steps in flight. Stated in `docs/operations.md`.
- **Concurrency as a spend limit**: capacity counts live leases, foreground runs included.
- **No spend without progress**: a crashing task is retried once with a delay, then blocked (`maxAbandons`); decision 0018's probe and `--force` rules are untouched; `runner stop` drains by default so no step is paid twice.
- **Free by construction**: runner supervision, `review`, `cost`, `backup`, `publish`, `status`, `doctor`, and both pass-through handlers call no model.

---

## 9. Backup

**What** (`adapters/src/backup/fs-backup.ts`):
1. Database: `VACUUM INTO '<backup>/factory.db'` on its own connection (a consistent snapshot while others write), then `PRAGMA integrity_check` and `user_version` on the copy.
2. `runs/`: a recursive copy, skipping `.lock` and `*.tmp`, hashing each file while copying into `files.jsonl` (`path, bytes, sha256`). Tasks with a live lease are listed in the manifest as `liveTasks`; their folders are copied as they are at that moment (line-appended logs, atomic JSON writes).
3. Each registered product: `git bundle create projects/<projectId>.bundle --all` in the product repo, then `git bundle verify`. Every branch and tag is included, the task branches too. Uncommitted changes are not; the manifest records `dirty: true` so the Operator knows.
4. `manifest.json`: id, time, build, schema version, trigger (`manual` or `daily`), the three parts with sizes and hashes, one entry per product (`bundled`, `missing`, `failed`, `empty`, with the error), what is excluded, and `status: complete | partial`.

**Not included, on purpose**: `.env` (secrets; recreate it from `.env.example`), worktrees (rebuilt from the branches), `claude/`, `tmp/`, `browsers/`, other backups.

**Where**: always `<home>/backups/<id>/`, written as `<id>.partial` and renamed when finished. When `APPTORIA_BACKUP_DIR` (or `--to`) is set, the finished folder is copied to `<target>/<id>/` and checked against `files.jsonl`. The target must exist (the factory does not create drive roots), must not be inside `APPTORIA_HOME`, and may be an external drive or a synced folder. Target missing or the copy failing: the local backup stands, exit 2, a `warn` notice.

**When**: `apptoria backup` on demand; daily from the runner (5.8). With the runner stopped there is no daily backup; `apptoria status` shows the age and warns after 48 hours.

**Retention**: keep the newest `backup.keep` (7) complete local backups and `backup.keepOffMachine` (30) at the target; never delete the only complete one; delete `.partial` folders older than a day. One backup at a time (`backups/.lock`).

**Restore** (`docs/operations.md`, and tested):
1. `apptoria backup restore <id or path> --into <empty folder>`: verifies the hashes, copies `factory.db` and `runs/`, recreates each product as a repository under `<into>/projects/<projectId>` (`git init`, fetch every ref from the bundle, check out the default branch), points `projects.location` in the restored database at those folders (`--keep-locations` leaves the original paths), and ends every live lease and runner row in the restored copy.
2. Stop the runner, point `APPTORIA_HOME` at the restored folder (or swap the folders), recreate `.env`, run `apptoria status` and `apptoria doctor`.
3. Tasks continue with `runner start` or `resume`: `ensureWorkspace` now recreates a missing worktree from the task branch and rewrites `run.json` (self-heal), so stale worktree paths in a restored `run.json` are harmless.
The command refuses a folder that is not empty and never restores in place.

---

## 10. Publish

`apptoria publish <project>` is the only code path that pushes, and only the Operator's foreground command calls it. The runner, the workers, and the housekeeping jobs never do.

> **Amended on 2026-12-07 (decision 0020):** publish no longer pushes the local history. It delivers the product only: one commit whose tree is the default branch's tree minus the factory-internal paths (`brain/`, from `INTERNAL_DELIVERY_PATHS` in `core/src/delivery.ts`), built in a temporary index (`read-tree`, `rm --cached`, `write-tree`, `commit-tree`), authored by the product repo's own git identity, with a neutral message (`Release <date>` or a checked `--message`), parented on the fetched remote tip (a root commit when the remote has no branch), and recorded in `refs/apptoria/delivery/<branch>`. Nothing is pushed when the stripped tree equals the remote tip's tree. `--branch` and `--tags` are refused; `--tag <name>` tags the delivery. Steps 3 (credentials, secret files, factory data), 6, and 7 below are unchanged; in steps 3 to 5 read "the delivery" for "each ref". See docs/operations.md section 6.

1. **Resolve**: the project from the registry; `--remote` (default `origin`) from the product repo's own git config.
2. **No remote**: with `--url`, the factory runs `git remote add <name> <url>` in the product repo (after confirmation) and continues. Without it: exit 1 with `Product <id> has no remote named origin. Create an empty repository (private recommended), then run: ... publish <id> --url https://github.com/<owner>/<repo>.git`. The factory does not create repositories in this milestone.
3. **Preflight, each a refusal with a clear message**:
   - A URL with embedded credentials is refused, in `--url` and in the existing remote.
   - The product repo must not be the factory clone, and must not contain `APPTORIA_HOME` inside its working tree.
   - The tree of each ref to push (`git ls-tree -r --name-only`) must contain no path under `.apptoria/`, no `factory.db`, and no secret file by the rules of `packages/hooks/src/secrets.ts` (`.env`, `.env.*` except examples, key files).
   - Refs: the default branch only. `--branch` adds named branches; `factory/*` task branches only when named explicitly. `--tags` adds tags. There is no `--all`, no `--mirror`, and no force.
4. **Show and confirm**: remote URL (masked), each ref with the number of commits ahead of the remote (`git ls-remote` plus `rev-list`), then `Push? [y/N]`. `--yes` is required without a terminal. `--dry-run` stops here after `git push --dry-run`.
5. **Push**: `git push <remote> refs/heads/<b>:refs/heads/<b>` per ref, hooks disabled.
6. **Auth**: with `GITHUB_TOKEN` set (environment or `.env`) and an `https://github.com/` remote, the token goes to git only as environment config for that one process: `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0=http.https://github.com/.extraheader`, `GIT_CONFIG_VALUE_0=AUTHORIZATION: basic <base64 of x-access-token:TOKEN>`. It is never in the URL, in `argv`, in git config on disk, or in `process.env` of the CLI. Without a token, or for another host or an SSH URL, git uses the Operator's own credentials (Git Credential Manager or the SSH agent).
7. **Result**: a non-fast-forward or an auth failure is `rejected`, exit 2, with scrubbed git output and what to do (`the remote has commits your local main lacks; merge them by hand, then publish again`). Every attempt is one row in `publications`. `apptoria projects` lists each product with its location, remote, and last publication.

---

## 11. Concurrency and failure analysis

**SQLite with several processes** (runner, up to 3 workers, CLI commands, a backup):
- WAL lets readers run during a write. Every write is `BEGIN IMMEDIATE` or one statement, so there is no read-to-write upgrade and no deadlock; `busy_timeout = 5000` covers contention, and all write transactions are a few statements.
- No connection holds a read transaction between calls, so checkpoints are not starved by the long-lived daemon.
- `claimNext` reads capacity and inserts the lease in one transaction; the partial unique index is a second guard against two live leases for one task.
- `VACUUM INTO` takes a read snapshot and does not block writers.
- WAL needs a local disk. `docs/operations.md` and `doctor` say so; a synced folder is fine as a backup target, not as `APPTORIA_HOME`.
- Additive migration: an older process keeps working against the new schema; a newer database stops an older build with a clear error.

| Failure | What happens |
|---|---|
| Worker crashes or is killed | Supervisor releases the lease as `crashed`; one delayed retry; the second in a row blocks the task with the last log line |
| Runner killed, workers alive | Workers keep heartbeating and finish their current run; they release their leases themselves. A new runner sees the live leases, counts them, and claims only the free slots |
| Everything killed, or reboot | First tick of the next runner reaps by pid and boot time, at once; tasks continue from the stored state. The task lock file from before the boot is treated as stale (new rule), so pid reuse cannot hold a task |
| Power loss mid-write | SQLite journal recovery; JSON artifacts are written by temp file and rename. A transition may be in the database and missing from `events.jsonl`; the database is the truth |
| Hard kill mid-build | The worktree may hold uncommitted edits. The next builder attempt runs in that tree; verification already fails a dirty tree and feeds the report to the builder |
| Laptop sleep | Tick gap detection skips reaping once; same-host leases with a live pid get 10 minutes of grace |
| Two `runner start` at once | One registers; the other finds it live and exits 0 |
| Operator command while the worker runs the task | `resume`, `answer`, `plan` on a leased task: a clear "running in the runner" message. `cancel`: kill request, then cancel. Waits are never leased, so answering never races the runner |
| Foreground run and runner on one task | `claimTask` refuses a leased task; the task lock is the last line |
| Two tasks, same product, starting together | Staggered claims plus a retry in `git()` on lock errors (`index.lock`, `packed-refs.lock`, "another git process"), five tries with backoff |
| Merge conflict or a dirty main tree on approve | Aborted; the task stays at `risk` with the reason |
| Daily cap reached | Running steps finish; next steps defer to midnight; no claim |
| Backup target unplugged | Local backup complete, exit 2, notice |
| Database locked longer than 5 seconds | The command fails with SQLite's error and exit 1; the runner logs it and retries next tick (a tick never throws out of the loop) |
| Disk full | Writes fail, steps fail, tasks block or crash-retry once then block; `runner status` shows the last error |
| Runner on an older build after an update | Reported by `status`; workers are new processes from the new build, and the only contract between the two is `worker T --lease id` plus `WORKER_EXIT` |

---

## 12. Security

- **Nothing outside the factory folder**: logs, notices, backups, and the no-hooks folder are under `APPTORIA_HOME`. The only writes elsewhere are the ones the Operator names: the product repo (merge on approve, `remote add` on publish) and the backup target. No service, no registry entry, no scheduled task, no global install.
- **Secrets**: the daemon and workers are started with the real environment only; `.env` values stay inside each CLI process (decision 0017) and are never passed down by the supervisor. Agents still receive only the allowlisted environment; `GITHUB_TOKEN` is not on it and is read only by `publish`.
- **Logs**: `scrub()` masks the values of every `*_API_KEY`, `*_TOKEN`, and their base64 header forms, plus `user:pass@` in URLs, in the runner log writer, the task log writer, `GitError` messages, and publish output. Defense in depth: the factory does not log these values in the first place.
- **Product git hooks**: a product can point `core.hooksPath` into its own tree, which the builder can write. Every git command the factory itself runs in a product repo (worktree add, merge, bundle, push) therefore runs with `-c core.hooksPath=<home>/tmp/no-hooks`, so product hooks never run with the Operator's privileges outside an agent's guarded shell. Milestone 4 installs its own merge gate and revisits this.
- **Agents and the new folders**: a hooks test asserts that builder, reviewer, and supervisor policies deny reads and writes under `runner/` and `backups/`, and still deny `git push` and `git merge`.
- **Push is human-only**: a test asserts that `ProjectPublisher` is imported only by `publish-command.ts`. Preflight keeps factory data and secret files out of what is pushed.
- **Approve is human-only**: `approveChange` is reachable only from `decision-command.ts`; it records who decided, and it refuses a branch that changed after review.
- **Backups** hold transcripts and product code in clear text and never hold `.env`. The off-machine folder must be one the Operator trusts.
- **Worker command**: `apptoria worker` refuses a lease id that is not live for that task, so it cannot be used to run a task outside the queue.
- **Client output**: none in this milestone. Notices, logs, cost reports, and review summaries are Operator-only and name machines and models freely; none is written through the client path.

---

## 13. Test plan (no API key, Linux and Windows)

Helpers: `FakeClock` (`now`, `sleep` resolved by `advance`, `startOfLocalDay`), `FakeTaskRunner` (records starts, exits on demand), `makeRunnerHarness` (in-memory SQLite with the fake clock, loop deps), an optional `delayMs` on fake script steps, and `ResumableScriptRunner` lists keyed by task id.

**core**: config (`dailyBudgetUsd`, `runner`, `backup` blocks; unknown keys rejected); env (`runnerDir`, `backupsDir`, `APPTORIA_BACKUP_DIR` with `~`); `OperatorDecisionSchema`, `BackupManifestSchema`; verdict by `operator`.

**adapters, SQLite**
- Q1 migration from a milestone 2 database file: tasks keep their state, get `dispatch = manual`; newer `user_version` throws.
- Q2 `claimNext`: priority then age; skips `manual`, leased, deferred, and non-runnable states; `risk` and waits are never claimed; respects `maxActive`; does not change the state.
- Q3 `claimTask`: refuses a leased task, ignores capacity. `heartbeat`, `request`, `release` (idempotent; abandon count up on `crashed` and `expired`, reset on `settled`), `reap` with a predicate.
- Q4 two connections: a second live lease for one task violates the unique index.
- Q5 contention across real processes (needs `dist`; required when `CI` is set, as the engine tests are): four child processes each claim and release 200 times on one file; no `SQLITE_BUSY` error surfaces, no task is ever leased twice, live leases never exceed `maxActive`.
- Q6 `SqliteCostLedger`: idempotent `record`, `total` with ranges, each `summarize` grouping. `SqliteRunnerRegistry`: register, a second register returns the live one, a dead one is replaced, stop request round trip.

**adapters, other**
- L1 task lock: a lock whose pid is alive but whose creation time is before boot is stale; a bare-number lock file still works.
- G1 `merge`: clean merge in the main tree; default branch not checked out (temporary worktree); conflict aborts and leaves both trees as they were; dirty main tree refused; `branch_moved`; rerun returns `already_merged`.
- G2 `bundle` and restore round trip: every branch and tag come back with the same shas.
- G3 `git()` retries on a held `index.lock` and gives up after five tries.
- G4 a product repo with `core.hooksPath` pointing at a hook that writes a marker file: worktree add, merge, bundle, and push leave no marker, on both platforms.
- P1 publisher against a local bare repository as the remote: first push, up to date, non-fast-forward is `rejected`, `--dry-run` pushes nothing, extra branch, tags.
- P2 token: with a token and an `https://github.com/` URL the child environment carries the three `GIT_CONFIG_*` values and `argv` carries none; other hosts and SSH URLs get none; `scrub` masks the token and its base64 form.
- P3 preflight refusals: URL with credentials, a tree containing `.env`, a tree containing `.apptoria/x`, the factory clone as the product.
- B1 backup: database snapshot opens with the same row counts and `integrity_check = ok`; `runs/` copied without `.lock`; bundles verify; a missing product gives `partial`; retention keeps N and never the last complete one; `.partial` cleanup; mirror to a second folder and verify; a missing target gives exit 2 and a complete local backup.
- B2 backup while two processes write tasks and events (needs `dist`): the snapshot is consistent.
- B3 restore into an empty folder, then `status` and a fake-engine `resume` of a parked task succeed against it; a non-empty folder is refused.
- N1 `FileNotifier` lines; log rotation and tail.

**orchestrator**
- R1 `RUNNABLE_STATES` equals handler states minus waiting states; `risk` is in neither.
- R2 `drive` with `shouldContinue`: stops before the next handler; the waiting-only predicate handles answers and returns at `analyzing`.
- R3 loop with the fake clock and fake runner: fills three slots, one claim per tick; a fourth task waits; a slot freed by an exit is refilled; tasks at `risk`, `awaiting_answers`, `plan_review`, `blocked` hold no slot (five such tasks plus three running leaves the count at three).
- R4 exits: `settled` at a waiting state sends exactly one notice with the hint; `crashed` defers, the second blocks with the note; `locked` defers; `yielded` is claimed again.
- R5 recovery: leases of a dead runner are reaped on the first tick and the tasks are claimed again; a live foreign lease counts toward capacity and is left alone; a tick gap skips one reap; boot-time rule.
- R6 stop: `drain` sets `yield`, claims nothing, exits when empty; `now` kills and releases `stopped` with no abandon; `--once` exits when idle.
- R7 daily cap: `gate` defers to local midnight instead of blocking, sends one notice, and the step cap is the minimum of the three; the loop does not claim over the cap and claims again after `advance` past midnight.
- R8 housekeeping: backup job due after 24 hours, never two at once; reminder once at 7 days, block at 14.
- R9 e2e with `InProcessTaskRunner` and `FakeAgentRunner`, the Done scenario in one process: three tasks for two temp repos, real loop, real SQLite file; two reach `risk`, the ambiguous one stops at `awaiting_answers`; the lease history shows at least two overlapping leases and never more than three.
- D1 decisions e2e: approve from `risk` gives `done`, the default branch contains the head, the worktree and branch are gone, `decision.json` has the merge; approve with a moved branch is refused and changes nothing; reject writes `verdict-2.json` by `operator`, the builder prompt contains the comments, unit `R2`, round 3 reviews run fresh and end at `risk` again; `cycleBase` keeps round 3 from tripping the limit.
- C1 `addBudget` unblocks a budget block; ledger rows match the metas after an e2e run; `--rebuild` from files gives the same totals.
- W1 `ensureWorkspace` recreates a deleted worktree from the branch.

**cli, in process**: `task --queue` leaves the task queued with `dispatch = runner` and exit 0; `resume`, `answer`, `plan` hand off when a runner row is live and run here with `--foreground`; `cancel` on a leased task sends `kill`; `review` output for a task at `risk`; `approve` and `reject` exit codes; `cost` views and `--json`; `backup --list` and `--verify`; `publish` confirmation, `--yes`, `--dry-run`, and the no-remote message; `status` header, markers, and the waiting block; `runner status` exit 4 when not running; `autostart --print` writes nothing; hints for `risk`.

**cli, child processes** (need `dist`; required when `CI` is set; each uses a temp `APPTORIA_HOME` and the fake engine)
- D2 daemon end to end: `runner start`, three `task --queue` calls for two repos, poll until two are `risk` and one is `awaiting_answers`; `answer --answers` hands it back and it reaches `risk`; `runner stop`; the pid is gone, no live lease or runner row remains, task logs exist.
- D3 the starter exits and the daemon lives on: run `runner start` as a child, wait for it to exit, then `runner status` reports a live runner with another pid. On `windows-latest` this is the detached-process check.
- D4 crash recovery: a script step with `delayMs`; kill the daemon and its workers mid-step; `runner start`; the tasks finish; no transition appears twice in `task_events`; `abandon_count` returned to 0.
- D5 `runner stop --now` during a delayed step, then start: the step runs again, no abandon is counted.
- D6 the worker refuses an unknown lease with exit 12.

CI stays as it is (lint, typecheck, tests on Ubuntu and Windows; image build and `status`). `typecheck` already builds `dist` before `test`, which the child-process tests rely on. One added image step: `docker run --rm apptoria-orchestrator runner status` must exit 4.

---

## 14. Smoke procedure on the Operator's Windows PC

Run from the factory folder in PowerShell. Test apps live in `..\testing-ground`. This milestone installs nothing new. The factory writes outside its folder only where a step says so: the merge in a test repo (step 6) and a push to a remote you create (step 8).

1. Update and check, no key needed:
   ```powershell
   corepack pnpm apptoria runner stop      # no runner yet: prints "not running"
   git pull
   corepack pnpm install
   corepack pnpm build
   corepack pnpm apptoria doctor
   corepack pnpm apptoria status
   ```
   Expected: `doctor` is ready and prints the git version; `status` shows `Runner: not running` and the existing tasks unchanged (they are `manual`; the runner will not touch them).
2. Two test products, once (skip any that exist):
   ```powershell
   foreach ($name in "demo-app", "demo-two") {
     if (-not (Test-Path ..\testing-ground\$name)) {
       # create it as examples\fake-run\README.md describes, as a git repo with one commit on main
     }
   }
   ```
3. Key-free run of the Done criterion (no cost), following `examples\fake-run\README.md` (Runner section):
   ```powershell
   $env:APPTORIA_HOME = ".apptoria\runner-dry"
   $env:APPTORIA_AGENT_RUNNER = "fake"
   $env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/script.json"
   corepack pnpm apptoria runner start
   corepack pnpm apptoria task "add a health endpoint" --repo ..\testing-ground\demo-app
   corepack pnpm apptoria task "add a health endpoint" --repo ..\testing-ground\demo-two
   corepack pnpm apptoria task "add a version endpoint" --repo ..\testing-ground\demo-app
   corepack pnpm apptoria runner status
   ```
   Expected: three `Created T-000N ... queued for the runner` lines and up to three running tasks.
4. Close the PowerShell window. Wait a minute. Open a new one in the factory folder, set the same three variables again, then:
   ```powershell
   corepack pnpm apptoria status
   corepack pnpm apptoria runner logs --notices
   ```
   Expected: the runner is still running; each task is at `awaiting_answers` (the script asks one question) under `Waiting for you`, with its command. Answer one with `answer --template` and `answer --answers` as in milestone 2; it is handed back to the runner and reaches `risk` without a foreground run.
5. Restart recovery: `corepack pnpm apptoria runner stop --now` while a task runs (or end the `node` processes in Task Manager), then `corepack pnpm apptoria runner start`. Expected: the task continues and finishes; `status T-NNNN` shows the lease history.
6. Decisions:
   ```powershell
   corepack pnpm apptoria review T-0001
   corepack pnpm apptoria approve T-0001
   git -C ..\testing-ground\demo-app log --oneline -3
   corepack pnpm apptoria reject T-0002 --comments "Rename the endpoint to /healthz"
   ```
   Expected: `T-0001 is done`, a merge commit `Merge T-0001: ...` on `main` of the test repo; T-0002 goes back to the builder (the fake script may run out of steps there, which blocks it with a clear note; that is fine for the dry run).
7. Cost and backup:
   ```powershell
   corepack pnpm apptoria cost
   corepack pnpm apptoria backup
   corepack pnpm apptoria backup --list
   corepack pnpm apptoria backup restore <id> --into .apptoria\restore-test
   ```
   Expected: zero-dollar rows per task; a complete backup under `.apptoria\runner-dry\backups\`; the restored folder has `factory.db`, `runs\`, and both repos.
8. Publish (optional; needs an empty private repository you create on GitHub, and either your own git sign-in or `GITHUB_TOKEN` in `.env`):
   ```powershell
   corepack pnpm apptoria publish demo-app --url https://github.com/<you>/<repo>.git --dry-run
   corepack pnpm apptoria publish demo-app
   ```
   Expected: before this step nothing exists on GitHub; after it, only `main` of that one product. Then:
   ```powershell
   corepack pnpm apptoria runner stop
   Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
   ```
9. Real run, bounded: with the variables removed, `corepack pnpm apptoria runner start`, then queue two small real tasks with `--budget 3` each for two products, close the terminal, and come back. Expected: each is at `risk`, a waiting state, or `blocked` with a note; `corepack pnpm apptoria cost --by task` matches `status`; the daily cap line shows the spend. Stop the runner when done.

If something fails: send the output of `corepack pnpm apptoria runner status`, `corepack pnpm apptoria runner logs --lines 80`, and `corepack pnpm apptoria status T-NNNN`. None of them contains a key or a token.

---

## 15. Risks and the phase 2 and 3 check

| Risk | Mitigation |
|---|---|
| The detached daemon does not survive the terminal on some Windows setups | Test D3 on `windows-latest`, smoke step 4; fallback with no code change: `runner start --foreground` in its own minimized window, documented |
| A task that crashes its worker burns money in a loop | `maxAbandons = 2`, a delayed single retry, then `blocked` with the log line |
| Pid reuse after a reboot | Boot-time rule in the lease reaper and in the task lock |
| Stale leases reaped too eagerly after sleep | Tick gap skip and the 10-minute same-host grace; the task lock still prevents a double run |
| Two tasks for one product collide in git | Staggered claims, lock retry, one worktree and branch per task; merge conflicts surface at approve and never touch `main` |
| Twelve engine processes at once | `limits.maxParallelReviews` and `maxConcurrentTasks` are config; rate limits are `transient` |
| Daily cap overshoot | Bounded by in-flight step caps; stated; the provider-side monthly limit on the key remains the hard stop |
| Approve merges before a risk classifier exists | Every merge needs the Operator's command, recorded with who and when; agents cannot merge; milestone 4 adds the classifier in front of the same commands |
| Merging into a working tree the Operator is using | Refused when tracked files are modified; always a merge commit; conflicts are aborted |
| Backups grow | Retention 7 and 30; sizes printed per backup; old task logs pruned |
| A backup taken mid-run is not a clean cut of a running task | The database is a consistent snapshot; run files are atomic or line-appended; live tasks are named in the manifest; a restored task reruns its current step |
| The ledger drifts from the meta files | Files are the truth; `--rebuild`; test C1 compares both |
| An old daemon after an update | Build line in `status`, `runner restart`, a two-value contract with the worker |
| The Operator forgets the runner is stopped | `status` says so first, and every hand-off prints it |
| Product hooks disabled surprises a product that relies on them at merge | Factory-run git only; the builder's own commits still run product hooks inside its guarded shell; revisit in milestone 4 |
| Token leaks through git output | Environment config, never `argv` or URLs; scrubbed output; test P2 |
| Scope: this milestone is larger than the 3 to 4 days in the build plan | Work packages 9 to 12 are independent and each can ship later without blocking the Done criterion (the criterion needs 1 to 6 and 11) |

Does this force a redesign in phase 2 or 3? No:
- The loop is ports only. A container worker is `runner start --foreground` with a Postgres `TaskQueue`; leases, heartbeats, requests, and the capacity count carry over as columns, and `claimNext` becomes `FOR UPDATE SKIP LOCKED`. Many runners are allowed by changing one predicate.
- `dispatch` is `runner` for everything a portal creates; `manual` is a local-CLI notion that costs nothing to keep.
- `spend` is the usage table that the dashboard and billing need, already keyed by tenant and project.
- `approveChange` and `rejectChange` are orchestrator entry points like `submitAnswers` and `decidePlan`; a PR approval webhook calls the same ones. `ProjectHost.merge` becomes a PR merge.
- `Notifier` stays the single seam for a channel; notices already carry task and level.
- Backup and publish are local-phase tools behind their own small surfaces and vanish cleanly when products live on GitHub and state lives in Postgres.
- Per-tenant quotas (phase 3) are the same capacity count and daily cap with a tenant-specific limit.

---

## 16. Implementation plan: work packages in order

One PR, one commit (or a short series) per work package. Gate after every package, from the factory folder: `corepack pnpm lint`, `corepack pnpm typecheck`, `corepack pnpm test`, all green on Linux and Windows, plus the named tests. Do not start a package while the previous gate is red.

**WP1. Schema, queue, and lock hardening** (sections 3.1, 3.2, 4.1)
Migration 3 and the newer-schema guard; `core/runner.ts`; the new `TaskQueue` on `SqliteTaskStore` (remove the state change from `claimNext`); `TaskRecord` fields; `process/pid.ts`; the boot-time rule and JSON lock file in `FsRunLog`; `SystemClock`.
Gate: Q1 to Q5, L1; every existing test green.

**WP2. Driver and foreground leases** (5.2, 5.3, 6.2)
`DriveOptions`; `RUNNABLE_STATES` with its test; `lease.ts` (`LeaseKeeper`, `withLease`, `continueRun` without the hand-off branch yet); every foreground run holds a lease; `ResumableScriptRunner` keyed by task; `ensureWorkspace` self-heal; git lock retry.
Gate: R1, R2, W1, G3; milestone 1 and 2 e2e and CLI tests unchanged.

**WP3. Runner loop** (4.2, 4.3, 5.5, 5.6)
`TaskRunner`, `RunnerRegistry` and its adapter, `InProcessTaskRunner`, `loop.ts`, `exits.ts`, `orchestrator.blockByFactory`, `FakeClock` and the harness.
Gate: Q6 (registry), R3 to R6, R9.

**WP4. Worker and daemon** (5.1, 5.4, 5.7)
`worker-command.ts`, `ChildProcessTaskRunner`, `detached.ts`, `runner-process.ts`, `runner-command.ts` (start, stop, status, logs, restart), `FileNotifier`, `log-files.ts`, `scrub.ts` in the log writers, `delayMs` in fake scripts.
Gate: D2 to D6, N1, on both platforms. This is the package that settles the Windows detached-process question; if D3 fails on Windows, stop and report before going on.

**WP5. Hand-off and status** (6.2, 6.3)
`task --queue/--foreground/--priority`; hand-off in `resume`, `answer`, `plan`; `cancel` with a kill request; status header, markers, waiting block; hints; help; `doctor` additions.
Gate: the in-process CLI tests for these; D2 extended with the `answer` hand-off.

**WP6. Spend ledger, `apptoria cost`, daily cap** (section 8)
`CostLedger` and its adapter; `writeStepMetas` hook; backfill; `cost-command.ts`; `limits.dailyBudgetUsd` in `gate`, the step cap, and the loop; `resume --add-budget`.
Gate: Q6 (ledger), R7, C1, CLI cost tests.

**WP7. Housekeeping** (5.8)
Job scheduler; stale waits (reminder and block); log rotation. The backup job is wired in WP10.
Gate: R8.

**WP8. Git for decisions** (4.4, section 12)
`ProjectHost.merge`; the no-hooks option on every factory-run git command.
Gate: G1, G4 on both platforms.

**WP9. Review, approve, reject** (section 7)
`review/summary.ts`, `handlers/decision.ts`, `handlers/closing.ts`, `OperatorDecisionSchema`, verdict by `operator`, `cycleBase`, the new parking note, the three commands.
Gate: D1, CLI tests for the three commands, the `examples/fake-run` expectation updated to the new note. If this package must be cut: ship `review` plus an `approve` that records the decision and prints the merge command.

**WP10. Backup and restore** (section 9)
`BackupManifestSchema`, `fs-backup.ts`, `ProjectHost.bundle`, `ProjectRegistry.list`, `pid-lock.ts`, `backup-command.ts`, the daily job, the status line.
Gate: B1 to B3, G2, R8 (backup job).

**WP11. Publish** (section 10)
`ProjectPublisher` and `GitRemotePublisher`, `publications`, `publish-command.ts`, `projects`, the import-boundary test.
Gate: P1 to P3, CLI publish tests. No test contacts GitHub.

**WP12. Docs, examples, decisions**
`docs/operations.md` (runner, logs, updating, backup and restore, publish, autostart with `runner autostart --print`); `docs/task-lifecycle.md` (leases, `dispatch`, the decision files, the pass-through states, the new note); `docs/architecture.md` sections 4.3, 6, and 7; `docs/build-plan.md` milestone 3 and what moved from milestone 4; README; `.env.example`; `examples/fake-run/README.md` (Runner section); draft decisions 0019 to 0021; `factory.config.ts` (`dailyBudgetUsd: 30`).
Gate: full suite on Linux and Windows CI, image job green including `runner status` exiting 4, then the Operator's smoke (section 14).

Milestone review before closing: confirm section 15's "no redesign" answers against the merged code, that no client artifact changed, and that the Done criterion holds on the Operator's PC: three tasks for two products, terminal closed, tasks finished or waiting on return, nothing on GitHub until `apptoria publish`.

---
