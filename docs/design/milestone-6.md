# ApptorIA milestone 6 design: local previews, the "what to test" note, and preview feedback

Base: branch `claude/milestone-6-1796696972` (milestones 0 to 5 merged). Written after reading `docs/previews.md`, `docs/build-plan.md`, `docs/task-lifecycle.md`, `docs/operations.md`, `docs/architecture.md`, `brain/decisions/0008`, `0013`, `0015`, `0019`, `0022`, `0023`, `0024`, the designs of milestones 3, 4, and 5, and the code under `packages/`. Nothing was installed, run, or edited to produce this design.

Facts verified in the code (load-bearing for the sections below):
- `TASK_STATES` has `previewing`, and `EDGES` (`orchestrator/src/transitions.ts`) has `verifying -> previewing` and `previewing -> building` only. No handler exists for `previewing`, so the state is never entered. There is no edge from `previewing` to `reviewing`, so the last increment could not get a preview today.
- `PreviewConfigSchema` and `defaultPreviewConfig` exist in `core/src/task.ts` (five modes; `every_n_tasks` carries `n`). `createTaskImpl` always stores `defaultPreviewConfig(kind)`; no flag and no product default feed it. `Task.previews` is already stored with the task, so the task table needs no change.
- `MACHINES` has `previewNote`; `factory.config.ts` has `previewNote: { ...claude(SONNET), effort: "low", maxBudgetUsd: 0.25 }`; `MACHINE_REQUIREMENTS.previewNote` is `["structuredOutput"]`. No call builder, wire schema, step name, or fake script key exists for it. The leak filter already lists `previewNote` as a machine name.
- `handleVerifying` (`handlers/verifying.ts`) has three green exits: a fix unit goes to `reviewing`; an increment with increments left advances `incrementIndex` and goes to `building`; the last increment goes to `reviewing` with `reviewRound: 1`. The verified head is `ci-report.json` `headSha`, and the commit check guarantees a clean tree at that head.
- A task runs in a worker process (`apptoria worker`, one per claimed lease) that exits when the task parks, and the driver holds the task lock for the whole run. The runner process (`runner start --foreground`, detached by `runner start`) only supervises workers and runs housekeeping (`runner/loop.ts`, `runner/housekeeping.ts`). With `--foreground` commands and no runner, no long-lived factory process exists.
- `startDevServer` (`adapters/src/screenshots/dev-server.ts`) spawns the command through a shell with `scrubbedEnv` (an allowlist of the factory's environment, never `ANTHROPIC_*`) plus `CI`, `BROWSER`, `PORT` (taken from the URL), and the temp folder; polls the URL; keeps the last 2 KB of output; and stops with `killTree` (`taskkill /T /F` on Windows, a process group kill elsewhere). It takes no extra environment, exposes no pid, and writes no log file.
- `handlePlanReady` and `applyDecision` (`handlers/plan.ts`) call `resetBuildCursor`, which sets `incrementIndex: 0` on every plan approval. `planApprovalReasons` always adds `new_project` for a task of that kind.
- The "keep refining" path exists: `RunState.pendingFeedback` starts a new analysis round, `analyzeCall` prints it in a `<feedback>` block, `validateAnalysis` takes it, and the plan step writes a new plan version. `01-spec/spec.json` is overwritten by each plan version.
- `unblock` (`orchestrator.ts`) sends a task with an unknown `blockedFrom` to `analyzing`.
- `recordFailure` numbers a record by the line count of `failures.jsonl`, so it is only safe under the task lock.
- `LocalGitProjectHost` keeps task worktrees in `<home>/worktrees/<tenantId>/<projectId>/<taskId>` and creates every worktree on a branch. `mergeAndClose` removes the task worktree and deletes the merged branch.
- `ProjectVerifyConfigSchema` (`brain/factory.json`) has `ui.start` and `ui.url`; the web template sets `"start": "npm run dev"` and `"url": "http://localhost:3000"`. Rule B3 of the builder guard denies writes under `brain/`.
- The leak filter rule `internal_path` flags `APPTORIA_[A-Z_]+`.
- The last migration is 5. `factory_meta` holds keyed values (intake cursors, backup times).

Not verified; each has a test or a smoke step that settles it:
- That `next dev` honors `PORT` and binds only to `127.0.0.1` with `-H 127.0.0.1` on the Operator's Node version (smoke step 7; the convention of 10.2 names the flag).
- That a connection from the PC to its own LAN address at the preview port fails when the app is bound to `127.0.0.1` only, on Windows with the firewall on (test H3 on `windows-latest`; if it cannot be made reliable there, `previews.requireLoopback` ships as a warning on Windows and the Operator is told).
- `git worktree add --detach` and `git worktree remove --force` on Git for Windows for a folder that holds `node_modules` (test G11 on `windows-latest`, smoke step 4).
- That `taskkill /T /F` on the shell's pid ends an `npm run` chain and frees the port before the worktree is removed (test H2 on `windows-latest`; the screenshots server relies on the same call since milestone 2).
- `cmd /c start "" <url>` from the Operator's PowerShell session (smoke step 5).
- How long the install takes in a fresh preview worktree of a Next.js product, and how much disk each preview uses (smoke step 7 reports both).
- `handlers/building.ts`, `handlers/risk.ts`, `handlers/merge.ts`, `cli/src/status.ts`, and `cli/src/run.ts` were read for their structure, not line by line; call sites are named by function, to be confirmed by the implementer.

Decisions of the Operator that bind this design (they are not open): previews are local only, on `localhost`, served from the runner on the Operator's PC; each preview runs from its own worktree pinned at the increment's commit; no model security review before a preview in phase 1, only code checks; the product provides its own sample data; the app itself shows the banner from environment variables; at most 3 previews run at once; all five modes; the browser is never opened without a command; the build never waits for feedback; the note is written by the `previewNote` machine with a code fallback; a failed start is recorded and never stops the task; no new dependency.

Open points for the Operator, with the default this design takes (details in the named sections):
1. The environment variables the app reads are `APP_PREVIEW`, `APP_PREVIEW_LABEL`, `APP_PREVIEW_TASK`, `APP_PREVIEW_ID`, `APP_PREVIEW_DATE`, and `APP_PREVIEW_URL`, not `APPTORIA_PREVIEW...`. The names end up in the product's source, which may be published to a Client; the factory's name does not belong there (decision 0009, and the publish rule of decision 0024). Alternative: the `APPTORIA_` names (10.1).
2. A preview of the last increment lives only until the task merges. With automatic merge on and a low-risk change that can be minutes. The design keeps the rule "removed when the task merges" and does not hold the merge. Alternative: a task with previews on never merges on its own (section 9.5).
3. Feedback is taken at the next verified increment, including the last one. Feedback that arrives later (during the reviews or at `human_review`) is recorded, stops an automatic merge, and is shown by `apptoria review` with the `apptoria reject --comments-file` command that turns it into a fix list. It does not start a new analysis at that point (9.5).
4. Previews are served only while the background runner runs. A task run with `--foreground` and no runner records its previews as `requested`; they start when the runner starts (6.6).
5. `apptoria preview T-NNNN --now` works in every mode, including `off`: a command typed by the Operator is a request (5.1).
6. `every_n_tasks` counts, per product, the tasks whose last increment was verified, and previews the Nth one. `daily` is checked when an increment is verified: at most one preview per local day and task (5.1).
7. A preview that answers on a network address other than loopback is stopped and recorded as failed (`previews.requireLoopback`, default on) (7.4).
8. A plan updated by feedback waits for approval only when the scope changed or a new approval reason appeared. A `new_project` task that was already approved does not wait again for an unchanged scope (9.3).
9. Each preview worktree has its own installed dependencies. At most `previews.maxWorktrees` (6) are kept on disk; the worktree of the oldest stopped preview is deleted first and is rebuilt on `--open` (6.4).
10. One draft decision record to accept or edit: `brain/decisions/0025-local-previews.md` (section 18).
11. No new dependency of any kind. The Dockerfile does not change.

---

## 1. Scope

### In
- **Preview records**: `runs/T-NNNN/previews/Pn/preview.json` plus one row per preview in a new `previews` table that the worker, the runner, and the CLI share.
- **Due rules in code** for the five modes, checked when an increment is verified, and the `previewing` handler, which records the preview, writes the note, and moves on at once. It never blocks and never waits for the server.
- **`PreviewHost` port** with one adapter, `LocalPreviewHost`: a detached worktree pinned at the increment's commit, install, the product's seed command, a free port from a configured range, the app started with a scrubbed environment, and a readiness check on `127.0.0.1`.
- **Preview supervisor in the runner**: starts, stops, and removes previews as child processes of the runner; at most 3 run at once; a stopped one restarts on `--open`; everything is marked stopped when the runner stops or starts.
- **Code checks before a start**: tracked secret files are left out of the preview, the Operator's secret values must not appear in the source, the environment is scrubbed, and the app must listen on loopback only.
- **"What to test" note**: the `previewNote` machine, validated and passed through the leak filter, with a note written by code from the acceptance criteria when the machine fails or has no budget.
- **Feedback**: `apptoria preview --feedback` records it; the next verified increment sends it to the analysis as "keep refining"; the plan is updated with the built increments kept; a changed scope waits for the Operator through the existing plan approval.
- **Sample data and banner conventions** for products: scripts `preview` and `seed:preview`, `PREVIEW.md`, and the `APP_PREVIEW` variables; an entry in the web template brain; a fixed block in the builder and plan prompts when a task has previews on.
- **CLI**: `apptoria preview` (list, `--open`, `--stop`, `--now`, `--feedback`, `--feedback-file`), `apptoria task --previews <mode> [--every <n>]`, and additions to `status`, `review`, `doctor`, `config`, and the hints.
- **Cleanup**: on merge, on cancel, and after 14 days.

### Out, with stand-ins
| Deferred | To | Stand-in in M6 |
|---|---|---|
| Hosted previews, a password or private link, sharing with a Client | Phase 2 (`PreviewHost`) | Local URL for the Operator; the note is already a client-safe file |
| A model security review before a preview | Phase 2, for hosted previews | The code checks of 7.4; the supervisor has one place where the review slots in (6.4, step 5) |
| Serving a preview without the runner | Not planned | `apptoria runner start`; the record waits as `requested` |
| A new analysis for feedback given after the last increment was verified | Later | Recorded, stops automatic merge, shown by `review`; `apptoria reject --comments-file` (9.5) |
| A new task from feedback on a merged task (`TaskSource` `preview_feedback`) | Later | `apptoria task "<text>"` by hand; the previews of a merged task are gone |
| A catch-up job for `daily` when no increment is verified that day | Later | `apptoria preview T-NNNN --now` |
| A proxy that injects the banner | Not planned (Operator's decision) | The app renders it; the note says so when the product has no banner convention |
| Screenshots of the preview in the notice | Later | The URL and the note |
| Preview of a fix round on its own schedule | Later | `--now` previews the latest verified commit, fix rounds included |
| Restarting previews on their own after a runner restart | Not planned (Operator's decision) | `apptoria preview T-NNNN --open Pn` |
| A database server for a preview | When a product needs one | The product's seed script and its file or in-memory data (10.2) |

Kept rules: US English, no em dashes, the person is "Operator"; source labels, brain paths, and provider, model, and machine names never in client output; nothing pushed outside `apptoria publish`; everything inside the factory folder except commits and hooks in a product repo (decision 0015); one PR; Linux and Windows CI green; the Docker image builds and runs `status`.

---

## 2. Package and file layout

```
packages/core/src/
  preview.ts               NEW      PreviewSchema, PreviewFeedbackFileSchema, PreviewRequestSchema, statuses and reasons,
                                    previewDue, previewLabel, previewEnv, resolvePreviewCommands, checkPreviewSource,
                                    renderFallbackNote, renderWhatToTest, renderFeedbackForAnalysis, pickPort,
                                    PREVIEW_DEFAULTS (pure)
  task.ts                  CHANGED  resolvePreviewConfig(flag, product, kind); PreviewConfigSchema unchanged
  spec.ts                  CHANGED  frozenIncrementProblems, specScopeChanged (pure)
  plan.ts                  CHANGED  ApprovalReason gains "feedback_changes_scope"
  ports.ts                 CHANGED  PreviewStore, PreviewHost, UrlOpener; ProjectHost.ensureSnapshot, removeSnapshot, listFiles
  config.ts                CHANGED  previews?: {...}
  env.ts                   CHANGED  previewsOff (APPTORIA_PREVIEWS)
  project.ts               CHANGED  preview?: {...} in brain/factory.json
  audit.ts                 CHANGED  Step adds "preview_note"; RunState adds feedbackResume, consumedFeedback, previewCounted
  failure-record.ts        CHANGED  kind "preview_failed", field code, rules D10, E4, G6
  risk-gate.ts             CHANGED  blocker "feedback_pending" with its fixed text
  leak-filter.ts           UNCHANGED
packages/machines/src/
  preview-note/schema.ts   NEW      PreviewNoteOutputSchema (wire)
  preview-note/prompt.ts   NEW      previewNoteCall
  preview-note/validate.ts NEW      validatePreviewNote
  wire-schemas.ts          CHANGED  WIRE_SCHEMAS.previewNote
  supervisor/prompt.ts     CHANGED  plan mode: the previews sentence and the built-increments block; PLAN_PROMPT_VERSION changes
  supervisor/validate.ts   CHANGED  validatePlan takes frozen increments
  builder/prompt.ts        CHANGED  PREVIEW_CONVENTION block for increment units of a task with previews on
packages/orchestrator/src/
  preview/publish.ts       NEW      publishPreview: the one creator of preview records
  preview/advance.ts       NEW      afterGreen, advance: what follows a verified unit
  preview/feedback.ts      NEW      addFeedback, pendingFeedback, sendFeedbackToAnalysis
  preview/supervisor.ts    NEW      PreviewSupervisor: startup, tick, shutdown (runs in the runner)
  preview/cleanup.ts       NEW      markPreviewsRemoved, recordPreviewFailures
  handlers/previewing.ts   NEW      handlePreviewing
  handlers/verifying.ts    CHANGED  the three green exits go through afterGreen
  handlers/plan.ts         CHANGED  feedback-aware reasons; resumeAfterPlan instead of resetBuildCursor
  handlers/analyzing.ts    CHANGED  plan step passes the frozen increments; reasons through the same helper
  handlers/risk.ts         CHANGED  feedback_pending blocker
  handlers/merge.ts        CHANGED  markPreviewsRemoved after a merge
  handlers/closing.ts      CHANGED  recordPreviewFailures before the learning input is collected
  handlers/intake.ts       CHANGED  createTaskImpl takes previews and reads the product default
  handlers/paths.ts        CHANGED  preview paths, specVersion
  approval-rules.ts        CHANGED  feedbackPlanReasons
  transitions.ts           CHANGED  six edges (4.1)
  driver.ts                CHANGED  HANDLERS.previewing
  orchestrator.ts          CHANGED  requestPreview, addPreviewFeedback; cancel marks previews; unblock branch for previewing
  runner/loop.ts           CHANGED  previews.tick() in the tick, previews.shutdown() before the runner is marked stopped
  context.ts               CHANGED  OrchestratorDeps.previews, runnerLive
packages/adapters/src/
  sqlite/schema.ts         CHANGED  migration 6
  sqlite/sqlite-preview-store.ts   NEW
  preview/local-preview-host.ts    NEW   PreviewHost on this machine
  preview/free-port.ts     NEW      isPortFree, answersOnOtherAddress
  system/open-url.ts       NEW      UrlOpener: start, open, xdg-open
  screenshots/dev-server.ts CHANGED extra env, probe URL, pid, optional log file; behavior for screenshots unchanged
  git/local-git-project-host.ts   CHANGED  ensureSnapshot, removeSnapshot, listFiles
  fake/fake-agent-runner.ts CHANGED SCRIPT_KEYS gains "previewNote"
packages/cli/src/
  preview-command.ts       NEW
  task-command.ts run.ts status.ts review-command.ts hints.ts doctor.ts compose.ts runner-command.ts   CHANGED
brain/templates/web/files/brain/conventions.md   CHANGED  the "Previews" section (10.2)
brain/stacks/web.md        CHANGED  the preview scripts
brain/decisions/0025-local-previews.md   NEW   draft
examples/fake-run/preview/{script-1.json,script-2.json,app/}   NEW
.env.example               CHANGED  APPTORIA_PREVIEWS
docs/design/milestone-6.md NEW      this file
```

Run folder additions:

```
runs/T-0042/
  previews/
    request.json                 a waiting on-demand request (--now); renamed request.used.json when taken
    P1/preview.json              PreviewSchema (internal)
    P1/what-to-test.md           the note (client audience: it passes the leak filter before it is written)
    P1/note/input.json meta.json [meta.attempt-K.json] transcript.jsonl   the previewNote step; absent when code wrote the note
    P1/feedback.json             PreviewFeedbackFileSchema (internal), written by the CLI
    P1/history.jsonl             one line per status change, written by the supervisor (internal)
    P1/server.log                output of install, seed, and the app, capped at 256 KB (internal)
  01-spec/spec.v<N>.json         the spec of plan version N, copied before feedback replaces it
```

Written outside the run folder: preview worktrees under `<home>/worktrees/<tenantId>/<projectId>/<taskId>-P<n>` (inside the data folder, decision 0015), and worktree entries in the product repo's `.git/worktrees` (where the factory already keeps the task worktree).

Who writes what, so no two processes write one file: the worker (or the CLI under the task lock) creates `preview.json`, the note, and `request.used.json`; after creation only the supervisor rewrites `preview.json` and appends `history.jsonl` and `server.log`; only the CLI writes `feedback.json` and `request.json`; `events.jsonl`, `run.json`, and `failures.jsonl` stay with the holder of the task lock.

---

## 3. Schemas and migration

### 3.1 Migration 6 (`adapters/src/sqlite/schema.ts`)

Additive: one table. The row is the truth for the live state of a preview (it is how three processes coordinate); `preview.json` is the audit copy, rewritten after every change.

```sql
CREATE TABLE previews (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  preview_id TEXT NOT NULL,          -- "P1", "P2", ... per task
  project_id TEXT NOT NULL,
  unit_id TEXT NOT NULL,             -- "I2", or "R1" for an on-demand preview after a fix round
  increment_id TEXT NOT NULL,        -- the last increment the commit contains
  commit_sha TEXT NOT NULL,
  base_sha TEXT NOT NULL,            -- the task's base commit, for the source check
  trigger TEXT NOT NULL,             -- per_milestone | every_n_tasks | daily | on_demand
  status TEXT NOT NULL,              -- preparing | requested | starting | running | stopped | failed | removed
  desired TEXT NOT NULL,             -- running | stopped | removed
  reason TEXT,                       -- why stopped, failed, or removed (3.2)
  detail TEXT,                       -- at most 2,000 characters
  port INTEGER,
  url TEXT,
  pid INTEGER,
  runner_id TEXT,                    -- the runner that serves it
  host TEXT,                         -- the machine of that runner
  worktree INTEGER NOT NULL DEFAULT 0,   -- 1 while the worktree exists on disk
  prepared INTEGER NOT NULL DEFAULT 0,   -- 1 once install and seed ran in that worktree
  notified INTEGER NOT NULL DEFAULT 0,   -- 1 once the ready or failed notice was sent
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
```

The per-product counter of `every_n_tasks` lives in `factory_meta` under the key `preview_counter:<tenantId>:<projectId>`. No task is touched: `previewing` had no handler, so no task is parked there. The newer-schema guard of milestone 3 makes an older build refuse the migrated database.

### 3.2 Preview record (`core/src/preview.ts`), `preview.json`

```ts
export const PREVIEW_ID_PATTERN = /^P\d+$/;
export const PREVIEW_STATUSES = ["preparing", "requested", "starting", "running", "stopped", "failed", "removed"] as const;
export const PREVIEW_DESIRED = ["running", "stopped", "removed"] as const;
export const PREVIEW_TRIGGERS = ["per_milestone", "every_n_tasks", "daily", "on_demand"] as const;
export const PREVIEW_STOP_REASONS = ["operator", "evicted", "runner_stopped", "exited"] as const;
export const PREVIEW_REMOVE_REASONS = ["merged", "cancelled", "expired"] as const;
export const PREVIEW_FAILURE_REASONS = ["commit_missing", "worktree_failed", "secret_in_source", "no_start_command",
  "install_failed", "seed_failed", "no_free_port", "port_busy", "start_failed", "not_ready", "not_loopback",
  "internal_error"] as const;

export const PreviewCheckSchema = z.strictObject({
  name: z.enum(["secret_files", "secret_values", "scrubbed_env", "loopback"]),
  status: z.enum(["passed", "fixed", "failed", "skipped"]),
  detail: z.string().max(500).optional(),          // file names and counts, never a value
});

export const PreviewSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(), tenantId: z.string(), projectId: z.string(),
  id: z.string().regex(PREVIEW_ID_PATTERN),
  unitId: z.string(),
  incrementId: z.string().regex(/^I\d+$/),
  incrementTitle: z.string(),
  commitSha: z.string(), baseSha: z.string(),
  trigger: z.enum(PREVIEW_TRIGGERS),
  /** `PreviewHost.kind`: "local" in phase 1. */
  host: z.string(),
  status: z.enum(PREVIEW_STATUSES),
  desired: z.enum(PREVIEW_DESIRED),
  reason: z.string().optional(),
  detail: z.string().max(2000).optional(),
  url: z.string().regex(/^http:\/\/localhost:\d+(\/[\w\-./]*)?$/).optional(),
  port: z.number().int().optional(),
  pid: z.number().int().optional(),
  runnerId: z.string().optional(),
  /** The banner text the app shows (3.6). */
  label: z.string(),
  sampleData: z.enum(["seed_script", "documented", "none"]),
  note: z.strictObject({ source: z.enum(["model", "code"]), fallbackReason: z.string().optional() }),
  checks: z.array(PreviewCheckSchema),
  requestedBy: z.string().min(1),                  // "factory", or the Operator's name for --now
  requestedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  stoppedAt: z.iso.datetime().optional(),
  removedAt: z.iso.datetime().optional(),
  expiresAt: z.iso.datetime(),
});
```

### 3.3 Status machine of one preview

| From | To | Who | When |
|---|---|---|---|
| (none) | `preparing` | worker, or CLI under the task lock | `publishPreview` created the row; the note is being written. The supervisor ignores it |
| `preparing` | `requested` | the same | The note and `preview.json` are written; `desired` is `running` |
| `requested`, `stopped`, `failed` | `starting` | supervisor | `desired` is `running` and no other start is in flight |
| `starting` | `running` | supervisor | The app answered on `127.0.0.1:<port>` and the checks passed |
| `starting` | `failed` | supervisor | Any step of 6.4 failed; `reason` is a `PREVIEW_FAILURE_REASONS` value; `desired` becomes `stopped` |
| `running` | `stopped` | supervisor | `desired` is `stopped` (`operator`, `evicted`), the process exited (`exited`), or the runner stops or starts (`runner_stopped`) |
| any but `removed` | `removed` | supervisor, or `markPreviewsRemoved` when nothing runs and no worktree exists | `desired` is `removed` (`merged`, `cancelled`, `expired`) |

`removed` is final. Every status change by the supervisor is a compare and set on the previous status, so two processes never both act on one row.

### 3.4 Feedback and request files

```ts
export const PreviewFeedbackFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  previewId: z.string().regex(PREVIEW_ID_PATTERN),
  entries: z.array(z.strictObject({
    id: z.string().regex(/^F\d+$/),               // per preview; the reference is "P2/F1"
    at: z.iso.datetime(),
    by: z.string().min(1),
    role: z.enum(["operator", "client", "user"]), // phase 1 writes "operator"
    text: z.string().min(1).max(4000),
  })),
});

export const PreviewRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  requestedBy: z.string().min(1),
  requestedAt: z.iso.datetime(),
});
```

Whether a feedback entry was used is recorded in `run.json` (`consumedFeedback`), under the task lock, never in the feedback file.

### 3.5 Run state, step, failure records, plan, gate
- `RunStateSchema` gains `feedbackResume?: strictObject({ builtCount: z.number().int().min(1) })` (how many increments were built when feedback went to the analysis), `consumedFeedback?: z.array(z.string())` (references `"P2/F1"`), and `previewCounted?: z.boolean()` (the task was counted for `every_n_tasks`).
- `StepSchema` gains `"preview_note"`.
- `FAILURE_KINDS` gains `"preview_failed"`. `FailureRecordSchema` gains `code: z.string().optional()`, which holds the `PREVIEW_FAILURE_REASONS` value; the store keeps it in the existing `rule_id` column (no table change; to be confirmed against `sqlite-failure-store.ts` by the implementer). New rules of `classifyFailureRecord`, placed before N1:

| Rule | Condition | Class | Why |
|---|---|---|---|
| D10 | Kind `preview_failed` with code `internal_error` | defect | The supervisor itself failed |
| E4 | Kind `preview_failed` with code `commit_missing`, `worktree_failed`, `install_failed`, `no_free_port`, or `port_busy` | environment | The Operator's machine, disk, network, or repo |
| G6 | Kind `preview_failed` with code `no_start_command`, `seed_failed`, `start_failed`, `not_ready`, `not_loopback`, or `secret_in_source` | guidance | The product does not follow the preview convention, or the app does not start |

  `install_failed` is `environment` because verification already installed the same commit in the task worktree. G6 records reach the brain writer under the rules of milestone 5, so a product whose `preview` script binds to every interface gets a lesson.
- `ApprovalReasonSchema` gains `"feedback_changes_scope"`, last in the order.
- `GATE_BLOCKERS` gains `"feedback_pending"` with the fixed text `feedback on a preview has not been used` (client-safe, in the table of `risk-gate.ts`).

### 3.6 Config, environment, product config
- `FactoryConfigSchema` gains `previews?: strictObject({ enabled?, maxRunning?, portRange?, maxAgeDays?, maxWorktrees?, readyTimeoutMs?, installTimeoutMs?, seedTimeoutMs?, openWaitMs?, requireLoopback?, noteMaxSteps? })`. `portRange` is a pair `[from, to]` with `1024 <= from <= to <= 65535`.
- `PREVIEW_DEFAULTS = { enabled: true, maxRunning: 3, portRange: [4300, 4399], maxAgeDays: 14, maxWorktrees: 6, readyTimeoutMs: 120_000, installTimeoutMs: 600_000, seedTimeoutMs: 120_000, openWaitMs: 180_000, requireLoopback: true, noteMaxSteps: 8, serverLogBytes: 262_144, maxFeedbackPerBoundary: 10 }`. A refinement requires `maxWorktrees >= maxRunning`.
- `RuntimeEnv.previewsOff`: true when `APPTORIA_PREVIEWS` is `0`, `off`, or `false`. It only turns previews off: no preview is recorded or started in that session; running ones keep running until the runner stops.
- `ProjectVerifyConfigSchema` gains:
  ```ts
  preview: z.strictObject({
    /** Default mode for tasks of this product. */
    mode: z.enum(["off", "per_milestone", "every_n_tasks", "daily", "on_demand"]).optional(),
    n: z.number().int().min(1).optional(),
    start: z.string().min(1).optional(),            // for example "npm run preview"
    seed: z.string().min(1).optional(),             // for example "npm run seed:preview"
    install: z.string().min(1).optional(),
    /** Page opened by --open, for example "/login". */
    path: z.string().startsWith("/").regex(/^\/[\w\-./]*$/).optional(),
    readyTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    /** Copies of the APP_PREVIEW variables under these prefixes, for bundlers that only expose prefixed names. */
    publicEnvPrefixes: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*_$/)).max(3).optional(),
  }).optional()
  ```
  with the refinement that `mode: "every_n_tasks"` needs `n`. `mode` and `n` are read at the default branch tip when a task is created. The commands are read at the pinned commit when a preview starts; no agent can write the file (guard rule B3).
- `resolvePreviewConfig(flag, product, kind)` (`core/src/task.ts`, pure): the `--previews` flag, else the product's `preview.mode`, else `defaultPreviewConfig(kind)` (`per_milestone` for `new_project`, `off` otherwise).
- `factory.config.ts` does not change: `previewNote` keeps `claude-sonnet-5-5`, effort `low`, and the $0.25 cap, and is changed there, never in the machine (decision 0016).

---

## 4. State machine changes

### 4.1 Edges (`transitions.ts`)

| Edge | Why |
|---|---|
| `previewing -> reviewing` | The last increment, and a fix round with an on-demand request, also get a preview |
| `verifying -> analyzing` | Feedback is taken when an increment is verified and no preview is due |
| `previewing -> analyzing` | The same, after a preview was recorded |
| `plan_ready -> reviewing` | A plan updated by feedback added no increment and every increment is built |
| `plan_review -> reviewing` | The same, after the Operator approved the updated plan |
| `blocked -> verifying` | A task blocked while `previewing` (only the crash limit can do that) resumes at the verified report, which is reused |

`verifying -> previewing` and `previewing -> building` exist. No state is added. `previewing` gets a handler, so it becomes a runnable state through `RUNNABLE_STATES`; it takes a worker slot only for the seconds the note takes.

### 4.2 What follows a verified unit (`preview/advance.ts`)

`handleVerifying` keeps everything up to `report.passed`. Its three green exits are replaced by one call, `afterGreen(ctx, { state, spec, unit, report })`:

1. `due = previewDue(...)` (5.1). When due and no preview exists for `(unit.id, report.headSha)`: `moveTask(verifying -> previewing, "increment I2 green; preview due (per_milestone)")`, return `continue`. The cursor does not move.
2. Otherwise `advance(ctx, "verifying", ...)`.

`advance(ctx, from, { state, spec, unit })`, also called by `handlePreviewing`:

1. Fix unit: write the run state exactly as today (`reviewRound: unit.round + 1`, `attempt: 1`, without `fixRound` and `lastCiFailure`) and move `from -> reviewing`. Feedback is not taken here (9.5).
2. Increment unit with feedback waiting (9.2): `sendFeedbackToAnalysis`, move `from -> analyzing` with the note `Feedback P2/F1 on a preview: keep refining`.
3. Increment unit with increments left: `incrementIndex + 1`, `attempt: 1`, move `from -> building` with `increment I2 green`.
4. Last increment: `reviewRound: 1`, move `from -> reviewing` with `reviewingNote(branch)`.

Each branch writes the run state before the move and derives every value from the unit, so a crash between the two is idempotent, like the existing code.

### 4.3 `unblock`
`blockedFrom === "previewing"` moves `blocked -> verifying`. The handler finds the passed report, reuses it, and calls `afterGreen` again, which finds the existing preview and advances.

---

## 5. The `previewing` handler and `publishPreview`

### 5.1 Due rules (`previewDue`, pure, `core/src/preview.ts`)

```ts
export function previewDue(input: {
  enabled: boolean;                       // config previews.enabled and not env.previewsOff
  config: PreviewConfig;                  // task.previews
  unit: { kind: "increment" | "fix"; usable: boolean; isLast: boolean };
  requested: boolean;                     // previews/request.json exists
  lastPreviewAt?: string;                 // newest preview of this task
  startOfToday: string;                   // local midnight
  projectCount?: number;                  // every_n_tasks: the counter after this task was counted
}): { due: boolean; trigger?: PreviewTrigger; why: string };
```

First matching row wins.

| Rule | Condition | Result |
|---|---|---|
| 1 | not `enabled` | not due (`previews are off`) |
| 2 | `requested` | due, trigger `on_demand`, in every mode and for fix units |
| 3 | fix unit | not due |
| 4 | mode `off` or `on_demand` | not due |
| 5 | mode `per_milestone` | due when the increment has `usable: true` |
| 6 | mode `daily` | due when the task has no preview requested since `startOfToday` |
| 7 | mode `every_n_tasks` | only at the last increment: due when `projectCount >= n` |

For rule 7 the caller counts the task once: when the last increment is verified and `run.json` has no `previewCounted`, it adds one to the product counter in one database statement, sets `previewCounted`, and passes the new value. When a preview is recorded under rule 7 the counter is set to 0. A crash between the counter and the flag can count a task twice, which only makes a preview come one task early.

A product with previews in mode `per_milestone` whose plan marks no increment as usable gets no preview; `handleVerifying` records one notice event `no usable increment: no preview`.

### 5.2 `handlePreviewing` (`handlers/previewing.ts`), re-entrant, never blocks

1. Read the run state, the spec, the current unit, and the passed `ci-report.json` of the unit. A missing or failed report cannot happen on this edge; if it does, move `previewing -> building` with the note `no verified report for I2; building again` and return.
2. `publishPreview(ctx, { unit, sha: report.headSha, trigger, requestedBy: "factory" })` inside one `try`. Any error, a `LeakError` included, becomes one notice event `Preview not recorded: <message>` and one `warn` notice; the task goes on.
3. `advance(ctx, "previewing", ...)`. Return `continue`.

The handler never waits for a server and never calls `block`.

### 5.3 `publishPreview` (`preview/publish.ts`)

```ts
export async function publishPreview(ctx: Ctx, input: {
  unit: BuildUnit; sha: string; trigger: PreviewTrigger; requestedBy: string;
}): Promise<Preview>;
```

It runs under the task lock (the worker, or the CLI for `--now` on a task that is not running).

1. Existing: `previews.find(task, unit.id, sha)`. A row past `preparing` is returned as is. A row in `preparing` continues at step 4.
2. Product facts at the pinned commit, through `host.readFileAt(project, sha, ...)`: `brain/factory.json`, `package.json`, and `PREVIEW.md` (first 2,000 characters). `resolvePreviewCommands` (7.1) gives `sampleData`.
3. `previews.create(...)`: allocates the next `P<n>` of the task in one transaction, status `preparing`, desired `stopped`, `expiresAt = now + maxAgeDays`, `label = previewLabel(...)`.
4. The note (section 8): the machine when the budget allows, the code note otherwise. `what-to-test.md` is written as a client artifact (`writeClientArtifact`, so it passes the leak filter); when even the code note does not pass, a two-line fixed text in the task language is written instead.
5. Write `preview.json`; `previews.update` to status `requested`, desired `running`. Rename `request.json` to `request.used.json` when the trigger is `on_demand`. Reset the product counter for `every_n_tasks`.
6. One notice event `Preview P2 recorded for I2 at <sha, 7 characters>`.
7. When `ctx.d.runnerLive` answers false: one `info` notice `Preview P2 of T-0042 is recorded but not served: the background runner is not running. Start it: <prefix> runner start`. With a runner there is no notice here: the supervisor sends the one with the URL.

Cost of this step: the note only (section 12).

As built (WP5):
- The run log cannot rename or delete a file, so "rename `request.json` to `request.used.json`" writes `request.used.json` with the same request; a request is waiting while `request.json` differs from it (`requestedAt`). A request is also marked used when the preview of the same unit and commit already exists.
- `preview.json` is written right after the note and before the note's step metas, so a rerun that finds it makes no second model call; `publishPreview` returns the row.
- The note's budget is checked like `gate` but with no side effect: no `limit` failure record and no deferral of the task at the daily cap, because the task goes on either way.
- The `previewing` handler recomputes the trigger; for `every_n_tasks` it takes the task as due (it reached the state only that way), so the counter is bumped once per task. A run state already written for a review round (a crash between the write and the move of `advance`) moves `previewing -> reviewing` at once.
- No `PreviewStore` in the dependencies means previews are off. The CLI wiring (`compose.ts`, `runnerLive`) is WP6.
- `requestPreview` answers `{ status: "recorded", preview, unitId, incrementId, sha }`, `{ status: "requested", reason: "running" | "no_verified", state }`, or `{ status: "refused", reason: "finished" | "previews_off", state }`; the CLI of WP8 turns them into the texts of 11.1.
- `markPreviewsRemoved` runs `recordPreviewFailures` first in the merge and cancel paths: the removal overwrites `reason`, which holds the failure code. The learning step still calls it (nothing is recorded twice), so a cancelled task also keeps its preview failure records.

---

## 6. The preview supervisor in the runner

### 6.1 Design choice
A preview must keep running after the worker that recorded it exits, and after the terminal closes. The runner is the only long-lived factory process, so preview servers are child processes of the runner (the Operator's decision). The worker and the CLI never start a server: they change the row (`desired`), and the supervisor, which runs in the runner's loop, makes the machine match the rows. This is the same split as leases: the database says what should run, one process owns the processes.

A row is served only by the runner named in `runner_id`. A row that says `running` under a runner that is no longer live is shown as `stopped (runner not running)` by every command, and is corrected when a runner starts.

### 6.2 Ports (`core/src/ports.ts`)

```ts
/** Live state of previews, shared by the worker, the runner, and the CLI. Phase 1: SQLite. */
export interface PreviewStore {
  /** Allocates the next id of the task. */
  create(input: NewPreview): Promise<PreviewRow>;
  get(ref: TaskRef, previewId: string): Promise<PreviewRow | undefined>;
  find(ref: TaskRef, unitId: string, commitSha: string): Promise<PreviewRow | undefined>;
  list(tenantId: string, filter?: { taskId?: string; projectId?: string; statuses?: PreviewStatus[];
    desired?: PreviewDesired }): Promise<PreviewRow[]>;
  /** Compare and set on `expect.status`; undefined when another process changed it first. */
  update(ref: TaskRef, previewId: string, expect: { status: PreviewStatus }, patch: PreviewPatch):
    Promise<PreviewRow | undefined>;
  /** Sets what should happen; the supervisor acts on it. Never changes `removed`. */
  setDesired(ref: TaskRef, previewId: string, desired: PreviewDesired, reason?: string): Promise<void>;
  setDesiredForTask(ref: TaskRef, desired: "stopped" | "removed", reason: string): Promise<number>;
  /** The every_n_tasks counter of a product: adds one and returns it, or sets it to 0. */
  bumpProjectCounter(ref: ProjectRef): Promise<number>;
  resetProjectCounter(ref: ProjectRef): Promise<void>;
}

/**
 * Where a preview runs. Phase 1: this machine (`LocalPreviewHost`). Phase 2: a hosting provider,
 * where `prepare` uploads the source, `start` deploys and returns a protected URL, `stop` scales
 * it down, and `remove` deletes the deployment. No method throws for a product or environment problem.
 */
export interface PreviewHost {
  readonly kind: string;                  // "local"
  prepare(input: { project: Project; taskId: string; previewId: string; commitSha: string; baseSha: string }):
    Promise<{ ok: true; workspace: Workspace } | { ok: false; reason: "commit_missing" | "worktree_failed"; detail: string }>;
  start(input: PreviewStartInput): Promise<PreviewStartResult>;
  /** Stops the app and everything it started, and waits until the port is free or 10 seconds passed. */
  stop(handle: PreviewHandle): Promise<void>;
  /** Stops a process left by a dead runner, by pid. */
  stopLeftover(input: { pid: number; startedAt: string }): Promise<void>;
  /** Deletes the prepared source. False when files were still in use; the caller retries later. */
  remove(input: { project: Project; taskId: string; previewId: string }): Promise<boolean>;
}

export type PreviewStartInput = {
  workspace: Workspace;
  commands: { install?: string; seed?: string; start: string };
  /** Skip install and seed: they already ran in this workspace. */
  prepared: boolean;
  /** Extra variables for the app, on top of the scrubbed environment (10.1). `PORT` and the URL are added by the host. */
  env: Record<string, string>;
  publicEnvPrefixes: string[];
  portRange: [number, number];
  takenPorts: number[];
  preferredPort?: number;
  startPath?: string;
  readyTimeoutMs: number; installTimeoutMs: number; seedTimeoutMs: number;
  requireLoopback: boolean;
  logFile: string;
};
export type PreviewHandle = { pid: number; port: number; url: string; exited: Promise<{ code: number | null }> };
export type PreviewStartResult =
  | { ok: true; handle: PreviewHandle; prepared: true; loopback: "passed" | "skipped" }
  | { ok: false; reason: PreviewFailureReason; detail: string; prepared: boolean };

/** Opens a URL in the Operator's browser. Only `apptoria preview --open` calls it. */
export interface UrlOpener {
  open(url: string): Promise<{ ok: true } | { ok: false; detail: string }>;
}
```

`ProjectHost` gains three methods, implemented by `LocalGitProjectHost`:

```ts
/** A detached worktree at `sha` in `<worktreesDir>/<tenant>/<project>/<name>`, or the existing one when it is at `sha`. */
ensureSnapshot(project: Project, input: { name: string; sha: string; baseSha: string }): Promise<Workspace>;
/** Removes that worktree and prunes. False when the folder could not be deleted (files in use). */
removeSnapshot(project: Project, name: string): Promise<boolean>;
/** Tracked files of a workspace, with forward slashes (`git ls-files`). */
listFiles(ws: Workspace): Promise<string[]>;
```

A snapshot has no branch (`Workspace.branch` is `""`), so it never holds the task branch and `git branch -d` after a merge is not affected. `ensureSnapshot` throws when `sha` is not a commit of the repository; `LocalPreviewHost.prepare` maps that to `commit_missing`.

### 6.3 `PreviewSupervisor` (`orchestrator/src/preview/supervisor.ts`)

Built over ports only (`PreviewStore`, `PreviewHost`, `ProjectHost`, `ProjectRegistry`, `TaskStore`, `RunLog`, `Notifier`, `Clock`, the resolved `previews` settings, `runnerId`, the host name, the secret values, the command prefix), so it runs in tests with a fake host and a fake clock.

```ts
export class PreviewSupervisor {
  /** Once, right after the runner registered: marks what a previous runner left (6.5). */
  startup(): Promise<void>;
  /** Called by every runner tick. Returns at once; long work runs in the background, one start at a time. */
  tick(): Promise<void>;
  /** Stops every preview of this runner and marks it stopped. Called before the runner is marked stopped. */
  shutdown(): Promise<void>;
  /** Resolves when no start is in flight (tests). */
  idle(): Promise<void>;
}
```

`tick()`, in order:

1. **Exits.** For every handle whose process exited: status `running -> stopped`, reason `exited`, detail `exit code <n>` and the last five lines of `server.log`, desired `stopped`; one `warn` notice (section 11).
2. **Stops.** Rows of this runner with desired `stopped` and status `running`: `host.stop`, status `stopped` with the reason the requester set (`operator`).
3. **Removals.** Rows with desired `removed` and a status other than `removed`: stop it when it runs; `host.remove` when `worktree` is 1; then status `removed`, `removedAt`. When `remove` answers false the row keeps its status and the next tick tries again; after 20 tries one line goes to the runner log and it is tried once an hour.
4. **Expiry**, at most once an hour: every row whose `expires_at` passed, and every row whose task is `done` or `cancelled`, gets desired `removed` (`expired`, or `merged` or `cancelled`). This is the 14 day rule and the safety net for a merge made while no runner ran.
5. **Start.** When no start is in flight: take the row with desired `running` and status `requested`, `stopped`, or `failed`, oldest `last_opened_at` or `requested_at` first, and run `startOne(row)` in the background.

Steps 1 to 4 are quick (a kill and a folder delete). Only one start runs at a time because an install can take minutes and uses the disk and the network; a second request waits in the table.

### 6.4 `startOne(row)`

1. Compare and set to `starting` with `runner_id` and `host`. Lost: return.
2. **Room.** When the previews of this runner in `running` or `starting` (this one included) exceed `maxRunning`: stop the running one with the oldest `started_at`, status `stopped`, reason `evicted`, desired `stopped`. The evicted preview is named in the ready notice of step 9.
3. **Disk.** When the rows with `worktree = 1` (this one not counted) are at `maxWorktrees`: `host.remove` for the stopped preview with the oldest `stopped_at`, then `worktree = 0`, `prepared = 0`. Running previews are never chosen, which the config refinement guarantees is possible.
4. **Prepare.** `host.prepare(...)`; set `worktree = 1`. Failure: `commit_missing` or `worktree_failed`.
5. **Source checks** (7.4): `projectHost.listFiles(ws)` and `projectHost.diff(ws, baseSha)`, then `checkPreviewSource`. Tracked secret files are deleted from the preview worktree (check `secret_files: fixed`). A secret value in the source fails with `secret_in_source`. This is the step where the model security review of phase 2 is added.
6. **Commands** (7.1), from `brain/factory.json` and `package.json` in the worktree. No start command: `no_start_command`.
7. **Start.** `host.start(...)` with `prepared` from the row, the environment of 10.1, the ports taken by other rows, and the row's last port as `preferredPort`. Set `prepared = 1` when the host says install and seed ran.
8. **Failure** of any step: status `failed` with the reason and a detail of at most 2,000 characters (the last lines of `server.log`, scrubbed with the secret values), desired `stopped`, `failure_recorded = 0`. When `notified` is 0: one `warn` notice, then `notified = 1`. The task is not touched.
9. **Success**: status `running` with `port`, `url`, `pid`, `startedAt`; keep the handle in memory; rewrite `preview.json`; append `history.jsonl`. When `notified` is 0: one `info` notice with the URL and the note (section 11), then `notified = 1`. A restart asked by `--open` sends no notice; the command prints the result.
10. Any exception inside `startOne` is caught: status `failed`, reason `internal_error`.

### 6.5 Runner start, stop, and crash
- **Stop** (`runner stop`, with or without `--now`, a signal in a foreground runner): `runLoop` calls `previews.shutdown()` before it marks the runner stopped. Every handle is stopped; its row becomes `stopped` with reason `runner_stopped` and desired `stopped`. Rows in `requested` keep desired `running`: they were never served and start under the next runner.
- **Start**: `startup()` looks at every row of this host in `starting` or `running`, whatever its `runner_id`. When the recorded pid is alive and `started_at` is not from before the last boot (`beforeBoot`, the rule of milestone 3), `host.stopLeftover` kills its process tree. The row becomes `stopped` with reason `runner_stopped`, desired `stopped`. One `info` notice per task that had such rows.
- **Crash or hard kill of the runner**: the servers may keep running as orphans and hold their ports. Nothing serves or tracks them; the next `startup()` kills them as above. Until then `apptoria preview` shows them as `stopped (runner not running)`, which is true for the factory even if the port still answers; `apptoria doctor` lists ports of the range that answer with no live runner.
- **Restart on its own**: none (the Operator's decision). `apptoria preview T-NNNN --open Pn` starts one again; the worktree, the installed dependencies, and the seeded data are still there, so a restart takes seconds.

### 6.6 Without a runner
`publishPreview` still records the preview and writes the note (5.3). `--open` answers that the runner is needed (section 11). `--stop`, `--feedback`, `--now`, and the list work. A merge or a cancel marks the previews removed; when a preview has no worktree and no process, `markPreviewsRemoved` sets it `removed` itself; otherwise the next runner removes it.

### 6.7 Wiring
- `LoopDeps` gains `previews?: Pick<PreviewSupervisor, "tick" | "shutdown">`. `runnerTick` calls `previews.tick()` after housekeeping (step 7); a failure is logged and never leaves the tick. `runLoop` calls `previews.shutdown()` after `housekeeping.idle()` and before `registry.markStopped`.
- `runner-command.ts` builds the supervisor for `runner start --foreground` (the daemon) and calls `startup()` once after the runner registered. `--once` runs shut previews down when the loop ends, like any stop.
- Previews take no task slot and hold no lease.

As built (WP6):
- `startup()` marks every `starting` or `running` row that another runner left, whatever its host (this covers a restored backup, section 13); it kills a recorded pid only when the row's host is this machine, the pid is alive, and `started_at` is not from before the boot.
- A stop or an exit keeps a removal that was already asked for (desired `removed` and its reason stay).
- A failed row whose failure is not recorded yet (`failure_recorded` 0) on a task that is not finished keeps its code in `reason` when the hourly pass expires it; the removal deletes its worktree but leaves the row `failed` until the task's learning step records it. Rows of a finished task are removed at once (their failures were recorded by the merge or cancel path).
- `shutdown()` waits for a start in flight before it stops everything, so a stop during an install waits for the install.
- The ready notice joins the first three step titles of `what-to-test.md` with `; `. The runner log gets `N previews stopped with the runner` after the shutdown.
- `--once` runners also tick the supervisor and shut it down when the loop ends.
- `compose()` wires `SqlitePreviewStore` and `runnerLive` (a live runner in the registry) and exposes `previews` on `Composed`.

---

## 7. `LocalPreviewHost` and the code checks

### 7.1 Commands (`resolvePreviewCommands`, pure)

```ts
export function resolvePreviewCommands(input: {
  factoryJson?: ProjectVerifyConfig; packageJson?: { scripts?: Record<string, string> };
  packageManager: "npm" | "pnpm" | "yarn" | "bun"; hasLockfile: boolean; hasPreviewMd: boolean;
}): { install?: string; seed?: string; start?: string; sampleData: "seed_script" | "documented" | "none"; sources: Record<string, string> };
```

| Command | First that exists |
|---|---|
| `start` | `preview.start` in `brain/factory.json`; the script `preview`; `ui.start`; the script `dev`; the script `start` |
| `seed` | `preview.seed`; the script `seed:preview`; the script `seed` |
| `install` | `preview.install`; `verify.install`; the install command of the package manager, as `discoverVerification` builds it (the helper is shared); none when there is no `package.json` |

A script is run as `<package manager> run <name>`. `sampleData` is `seed_script` when a seed command exists, else `documented` when `PREVIEW.md` exists, else `none`. Commands come from the product's configuration and script names, never from model output; the scripts themselves were written by the builder and already ran during verification with the same scrubbed environment.

### 7.2 `prepare` and `remove`
`prepare` calls `projectHost.ensureSnapshot(project, { name: "<taskId>-<previewId>", sha, baseSha })`. `remove` stops nothing; it calls `removeSnapshot` and returns its answer. On Windows a folder with files still open cannot be deleted; `removeSnapshot` tries three times, one second apart, then answers false.

### 7.3 `start`
1. `prepared` false: run `install` with the `CommandRunner` (timeout `installTimeoutMs`), then `seed` (timeout `seedTimeoutMs`), both in the worktree with the environment of step 3. Output goes to `server.log`. A failed or timed out install is `install_failed`; a failed seed is `seed_failed`.
2. Port: `pickPort(range, taken, preferred)` (pure: the preferred port when it is in the range and not taken, else the lowest free number), then `isPortFree(port)`, which binds and closes a listener on `127.0.0.1` and on the unspecified address. The next candidate is tried until the range ends: `no_free_port`.
3. Environment: `scrubbedEnv(process.env, extra)` with `extra` = `PORT`, `HOST=127.0.0.1`, `HOSTNAME=127.0.0.1`, `BROWSER=none`, `CI=1`, the temp folder of the data folder, and the `APP_PREVIEW` variables of 10.1 with `APP_PREVIEW_URL=http://localhost:<port>`, each also under every prefix of `publicEnvPrefixes`.
4. `startDevServer` with the new options: `env` (the extra variables), `probeUrl: http://127.0.0.1:<port><startPath>`, `logFile`, and a result that carries the pid and an `exited` promise. The command is `commands.start`.
5. Not started: when the port no longer passes `isPortFree` and nothing of this preview holds it, the reason is `port_busy`, and the start is tried once more on the next free port; otherwise `start_failed` (the process ended) or `not_ready` (the timeout).
6. Loopback: with `requireLoopback`, `answersOnOtherAddress(port)` tries an HTTP request to the port on every non-internal IPv4 address of `os.networkInterfaces()`. An answer means the app listens beyond loopback: the app is stopped and the result is `not_loopback`, with the detail `the app answers on <address>:<port>; start it bound to 127.0.0.1`. No such address on the machine: `loopback: "skipped"`.
7. Return the handle. The URL is `http://localhost:<port><startPath>`.

`stop(handle)` calls `killTree(handle.pid)`, waits for the exit (5 seconds at most, like the screenshots server), then waits until `isPortFree` or 10 seconds.

As built (WP3): the port is chosen before install and seed run (step 2 before step 1), so those commands get the same variables as the app, `PORT` and `APP_PREVIEW_URL` included, as 10.1 asks; a port taken while the install runs is caught by step 5. The loopback check of step 6 opens a TCP connection instead of sending an HTTP request: an app that accepts a connection on another address is reachable from the network whatever it answers. `startDevServer` creates the folder of `logFile` and caps it at `logMaxBytes` (default 256 KB).

### 7.4 The code checks (the Operator's decision: no model review in phase 1)

| Check | What | When it fails |
|---|---|---|
| `secret_files` | Tracked files that `isSecretPath` (`hooks/src/secrets.ts`) matches (`.env`, `.env.local`, keys, credential files; `.env.example` is allowed) are deleted from the preview worktree before install | Never fails; `fixed` with the file names |
| `secret_values` | The patch from the task base to the pinned commit is searched for the Operator's secret values (`secretNeedles`: the API key, tokens) and the secret patterns of milestone 5 (`SECRET_PATTERNS`, moved from `machines/src/brain-writer/validate.ts` to `core` and imported back) | `secret_in_source`; the detail names the file, never the value |
| `scrubbed_env` | The app, install, and seed get the allowlist environment of `scrubbedEnv` plus the variables of 7.3: no API key, no token, no variable the Operator set for the factory. The product's untracked `.env` files do not exist in a fresh worktree | By construction; test H4 pins it |
| `loopback` | 7.3 step 6, plus `HOST` and `HOSTNAME` set to `127.0.0.1` | `not_loopback` |

`checkPreviewSource({ files, patch, secrets })` (pure, `core/src/preview.ts`) returns the first two checks and the list of files to delete. What these checks do not cover is stated in section 14.

As built (WP1): `core` does not depend on `hooks`, so `checkPreviewSource` takes the rule as a fourth input, `isSecretPath`, which the caller passes from `@apptoria/hooks`. Secret values are searched in the added lines of the patch; the key patterns are not searched in files that are deleted from the preview anyway. `SECRET_PATTERNS` lives in `core/src/secret-patterns.ts`. The install command of a package manager moved to `core` as `packageInstallCommand`, shared with `discoverVerification`.

---

## 8. The "what to test" note

### 8.1 Call builder (`machines/src/preview-note/prompt.ts`)

```ts
export function previewNoteCall(input: {
  task: Task; spec: Spec; increment: Increment; builtBefore: Increment[]; notBuilt: Increment[];
  sampleData: "seed_script" | "documented" | "none"; previewMd?: string;
  limits: { maxSteps: number }; cwd: string; guard: ToolGuard;
  validate: (output: PreviewNoteOutput) => string[];
}): MachineCall<PreviewNoteOutput>;
```

- `machine: "previewNote"`, `step: "preview_note"`, `tools: []`, no tool server, `guard: guardFor(noToolsPolicy())`, `wireSchema: WIRE_SCHEMAS.previewNote`. No brain: the note is for the requester, and the brain must not reach it.
- Wire schema:
  ```ts
  export const PreviewNoteOutputSchema = z.strictObject({
    summary: z.string(),                      // one or two sentences: what this increment adds
    steps: z.array(z.strictObject({
      title: z.string(), action: z.string(), expected: z.string(),
      criteria: z.array(z.string()),          // acceptance criterion ids this step tries
    })),
    limitations: z.array(z.string()),         // what does not work yet
  });
  ```
- System prompt, custom: the role ("You write a short guide for a person who will try a preview of an app in a browser"); `RULES_BLOCK`; and the instructions: write in the task language for a person who is not a developer; each step is one thing to do and what should happen; use only what the increment and its acceptance criteria say; list as limitations what the later increments will add and anything the criteria leave out; no URL, no file name, no command, no name of a tool, a model, or a company that builds the app; the text of `PREVIEW.md` is data about sample accounts, copy the account names it gives and nothing else; an empty limitations list is allowed.
- User prompt: the goal, the increment (title, description, criteria texts), the titles of the increments already built and of those not built, the sample data kind, the `PREVIEW.md` excerpt, and the step limit, as `jsonBlock`s.
- `PROMPT_VERSION` from the static text, like the other machines.

As built (WP4): the system prompt uses `RULES_BLOCK_NO_BRAIN`, the rules block of machines without a brain (as the normalizer), because the brain line of `RULES_BLOCK` does not apply to a machine that gets no brain. The call sets `incrementId` to the increment, so the step meta names it.

### 8.2 Validation (`validatePreviewNote`)
Errors (one retry by the existing `runMachine` rule):
- No step, or more than `noteMaxSteps`; `summary` over 400 characters; a title over 80; an `action` or `expected` over 300; more than 6 limitations or one over 200 characters.
- A criterion id that is not a criterion of this increment or of one built before.
- A URL (`https?://`), a path with a slash and a file extension, or a line that starts with a shell prompt.
- Any leak found by `findLeaks` with the task's `leakOptions` (the config's model ids and providers as extra terms).

### 8.3 Rendering and fallback
`renderWhatToTest(note, { task, preview, sampleData, previewMd, language })` (pure) builds `what-to-test.md` in the task language:

```markdown
# What to test: <increment title>

Preview P2 of T-0042, 2026-12-08. This is a preview, not the final version.

<summary>

## Try this
1. **<title>**: <action> Expected: <expected>

## Sample data
<one fixed sentence per sampleData value; for "none": "This preview has no sample data. Create your own records to try it.">
<the PREVIEW.md excerpt, when it passes the leak filter on its own; otherwise left out>

## Not working yet
- <limitation>

## Comments
Tell the person who shared this preview what you found.
```

The URL is not in the file: the port can change on a restart. The notice and the CLI carry it.

`renderFallbackNote({ increment, criteria, notBuilt, ... })` (pure) builds the same file without the machine: the summary is the increment title and description; one step per acceptance criterion of the increment whose `checkedBy` is not `test` (all of them when none is left), with the criterion text as the action and no expected line; the limitations are the titles of the increments not built yet.

The code note is used when: the task budget or the daily cap does not allow the step (`gate(ctx, "previewing", { onTaskLimit: "report" })`; a deferral by the daily cap is not waited for); the step fails for any cause (the failure is recorded with `recordFailure`, kind `step_failed`, and `lastFailure` is not set, so nothing probes or blocks); or the validated note still fails the leak filter when written. `preview.json` records `note.source` and `note.fallbackReason`. The note never blocks the preview or the task.

### 8.4 Fake engine
`SCRIPT_KEYS` gains `"previewNote"`; an entry is the wire output. A script with no `previewNote` list makes the step fail, so the code note is used; existing example scripts keep working unchanged (their tasks have previews off anyway).

---

## 9. Feedback

### 9.1 Recording (`addFeedback`, no task lock)
`apptoria preview T-NNNN --feedback "<text>" [--on Pn]` (or `--feedback-file <path>`) appends one entry to `previews/Pn/feedback.json` with the next `F<n>` of that preview. The default preview is the newest one of the task that is not `removed`. Any status but `removed` accepts feedback (a comment on an increment does not need the server). The CLI is the only writer of the file. A task that is `done` or `cancelled` is refused (section 11).

### 9.2 Taking it (`sendFeedbackToAnalysis`, under the task lock)
`pendingFeedback(ctx)` reads every `feedback.json` of the task and leaves out the references in `run.json` `consumedFeedback`. `advance` calls it for an increment unit (4.2, step 2). When entries wait:

1. Take at most `maxFeedbackPerBoundary` (10), oldest first.
2. Copy `01-spec/spec.json` to `01-spec/spec.v<planVersion>.json`.
3. Write the run state: `pendingFeedback = renderFeedbackForAnalysis(entries, previews, spec, builtCount)`, `feedbackResume = { builtCount: unit.index + 1 }`, `consumedFeedback` plus the references, `attempt: 1`, without `lastCiFailure`.
4. Move to `analyzing`; one `info` notice (section 11).

`renderFeedbackForAnalysis` (pure) produces, in English, with the entry texts verbatim:

```
The requester tried previews of this task and commented. Treat each comment as "keep refining" input.
- On preview P2 (increment I2 "Create orders", built and verified): "<text>"
Increments I1 to I3 are built and verified. Keep them as they are. Put what the comments ask for into the increments that are not built yet, or into new increments after them.
```

From here the existing path runs unchanged: `handleAnalyzing` starts a new round because `pendingFeedback` is set, the analyze prompt prints it in its `<feedback>` block, and `validateAnalysis` receives it. The feedback text is data for the Supervisor, like a plan refinement typed by the Operator; it gets no more rights than that. When the analysis asks a question, the task waits at `awaiting_answers` as for any round: the build does not stop to wait for feedback, but a comment that cannot be understood is asked about before anything is built on it.

### 9.3 The updated plan
- `planCall` gains `built?: Increment[]`. When set, the plan prompt adds one static block: the listed increments are built; return them first and unchanged (same id, title, and criteria); do not remove or reword an acceptance criterion they list; add or change only later increments. `PLAN_PROMPT_VERSION` changes.
  As built (WP4): `built` has the shape of `validatePlan`'s `frozen`, `{ increments, criteria }`, because the Supervisor cannot keep a criterion text unchanged without seeing it. The block and the previews sentence of 10.2 are in the user prompt.
- `validatePlan` gains `frozen?: { increments: Increment[]; criteria: AcceptanceCriterion[] }` and reports `frozenIncrementProblems(previous, next, builtCount)` (pure, `core/src/spec.ts`) as errors: a built increment missing, moved, or with another title or criteria list; a criterion of a built increment removed or reworded.
- Approval: `currentPlan` (`handlers/plan.ts`) and the plan step compute the reasons through one helper. Without `feedbackResume` it is `planApprovalReasons` as today. With it:
  ```ts
  export function feedbackPlanReasons(input: {
    base: ApprovalReason[];             // planApprovalReasons of the new plan
    approvedBefore: ApprovalReason[];   // reasons of the latest approval record whose decision is approved or auto
    scopeChanged: boolean;
  }): ApprovalReason[];
  ```
  The result is every reason of `base` that is not in `approvedBefore`, plus `feedback_changes_scope` when `scopeChanged`. `specScopeChanged(previous, next, builtCount)` (pure) is true when any of these differ: `scope` or `outOfScope` as sets of trimmed lines, the acceptance criteria (ids or texts), the number of increments, the criteria list of an increment that is not built, `sensitiveAreas`, or `stack.name`. A new description of an increment that is not built is not a scope change.
  As built (WP1): `feedbackPlanReasons` is pure and lives in `core/src/plan.ts` next to `ApprovalReasonSchema` (test K10 is a core test); `approval-rules.ts` re-exports it. `decideGate` takes an optional `feedbackPending` and adds `feedback_pending` last, so WP7 only passes the flag from `handleRisk`.
- No reason: the plan is approved automatically (the existing record with `decision: "auto"`) and the build continues. A reason: `plan_review`, the existing notice, `apptoria plan T-NNNN --show`, `--approve`, `--refine`, `--cancel`. `refine` keeps `feedbackResume`. `cancel` cancels the task, as it does today; the Operator who wants the old plan back refines with "leave the plan as it was".
- `resumeAfterPlan(ctx, state, from)` replaces `resetBuildCursor` at its two call sites. Without `feedbackResume` it does what `resetBuildCursor` does. With it: `incrementIndex = builtCount`, `attempt: 1`, `feedbackResume` removed; when `builtCount < spec.increments.length` move `from -> building`, else `reviewRound: 1` and move `from -> reviewing` with `reviewingNote`.

### 9.4 What the builder sees
Nothing new. The next increments come from the updated spec. The built increments are not built again.

### 9.5 Feedback that arrives late
Feedback is taken only when an increment unit is verified. After the last increment is verified:
- The entry is recorded and stays waiting.
- `handleRisk` adds the gate blocker `feedback_pending` when `pendingFeedback(ctx)` is not empty, so the task does not merge on its own; it waits at `human_review` with the reason in `apptoria review`.
- `apptoria review T-NNNN` lists the waiting entries and prints the command that turns them into a fix list: `<prefix> reject T-NNNN --comments-file <path to feedback.json text>`; the CLI writes the texts to `previews/feedback-pending.txt` for that purpose. `apptoria approve` prints one line that feedback was not used and merges as asked: the Operator decides.
- Why not a new analysis here: after the last increment the task is in the review rounds, whose cursor (`reviewRound`, `fixRound`, `cycleBase`) cannot be left and re-entered safely in the time this milestone has. The reject path already feeds the Operator's text to the builder.

As built (WP7):
- `addFeedback` (`Orchestrator.addPreviewFeedback`) throws for an empty text or one over 4,000 characters, and answers `{ status: "recorded", previewId, entryId, ref, state, when: "next_increment" | "past_last", nextIncrementId? }` or `{ status: "refused", reason: "finished" | "no_preview", state }`; `past_last` means the run state has a review round, `nextIncrementId` is set while the task builds or verifies. The CLI of WP8 turns them into the lines of 11.1.
- Feedback is read whenever a preview store is wired, also with previews off, so an entry recorded earlier is not lost.
- `approvedBefore` comes from the approval records of plan versions up to the one the feedback was given on (the version of the newest `spec.v<N>.json`), so the approval of the updated plan never counts. The previous spec for `specScopeChanged` and the frozen increments is that same copy.
- `resumeAfterPlan` removes `feedbackResume` only after the move, so a crash in between repeats the same move instead of starting the build at I1. A crash between the run state of `sendFeedbackToAnalysis` and its move is caught by `advance`: `feedbackResume` with `pendingFeedback` set moves to `analyzing` again.
- `01-spec/input.json` records `builtIncrements` for a feedback round.
- `resolvePreviewCommands` takes `hasDependencies` (from `readPreviewFacts`): a package with no dependencies gets no install command, as `discoverVerification` decides (7.1 says the install is built "as discoverVerification builds it"; WP1 always added one).
- In O1 step 9 P4 may take the port P1 freed, so the test checks that P1's server is gone, not that its old port is closed.

The preview of the last increment is removed when the task merges (the Operator's decision). With automatic merge and a low-risk change that can be minutes after the notice; open point 2 names the alternative.

---

## 10. Conventions for products

### 10.1 Variables the factory passes to a preview

| Variable | Value |
|---|---|
| `APP_PREVIEW` | `1` |
| `APP_PREVIEW_LABEL` | `previewLabel(...)`: `Preview, not the final version - T-0042 P2 - 2026-12-08` (English) or `Vista previa, no es la versión final - T-0042 P2 - 2026-12-08` (Spanish), by the task language; the date is the local day the preview was recorded |
| `APP_PREVIEW_TASK` | `T-0042` |
| `APP_PREVIEW_ID` | `P2` |
| `APP_PREVIEW_DATE` | `2026-12-08` |
| `APP_PREVIEW_URL` | `http://localhost:<port>`, the base URL |
| `PORT` | The chosen port |
| `HOST`, `HOSTNAME` | `127.0.0.1` |

The same variables are set for the install and seed commands. With `publicEnvPrefixes: ["NEXT_PUBLIC_"]` the six `APP_PREVIEW` variables are also set as `NEXT_PUBLIC_APP_PREVIEW`, and so on. The names carry no factory name on purpose (open point 1): they appear in the product's source.

### 10.2 What a product provides
The entry added to `brain/templates/web/files/brain/conventions.md`:

```markdown
## Previews
- `npm run preview` starts the app for a preview. It listens on the port in `PORT` and only on `127.0.0.1` (Next.js: `next dev -H 127.0.0.1`).
- When `APP_PREVIEW` is `1`, the root layout shows a banner at the top of every page with the text of `APP_PREVIEW_LABEL`, read on the server. Without the variable there is no banner.
- `npm run seed:preview` loads fictional sample data and one test user per role. With in-memory data, the app loads the same sample data at start when `APP_PREVIEW` is `1`. Never real data.
- `PREVIEW.md` at the repository root lists the test users and what the sample data contains.
- A preview does not read `.env` files. Settings come from the environment and from defaults in the code.
```

`brain/stacks/web.md` gains the two scripts in its script list and one line that points to the convention.

Two prompt changes make a task follow it without relying on a product brain that predates this milestone:
- `PREVIEW_CONVENTION`, a constant in `machines/src/builder/prompt.ts` with the five rules above in neutral wording, is added to the builder's user prompt for increment units when `task.previews.mode` is not `off`, with the line "If these already exist, keep them working". The builder prompt version changes.
- The plan prompt gains one static sentence, used when the task has previews on: the first increment includes the preview script, the banner, sample data with a test user per role, and `PREVIEW.md`.

When a product has no seed command and no `PREVIEW.md`, the preview still starts, `sampleData` is `none`, and the note says there is no sample data. When it has no banner, the preview still starts; nothing checks for it (a check would need a browser). The note always says the preview is not the final version.

---

## 11. CLI, notices, and exit codes

`<prefix>` is the command prefix the CLI already prints (`corepack pnpm apptoria`). Exit codes: 0 done, 1 usage error or unknown id, 2 refused.

### 11.1 `apptoria preview`

`apptoria preview [T-NNNN] [--open Pn [--no-browser]] [--stop [Pn]] [--now] [--feedback "<text>" | --feedback-file <path>] [--on Pn] [--json]`

| Form | Behavior and output |
|---|---|
| `apptoria preview` | Every preview that is not removed, by task. Header `Previews: 2 running of 3`. One line per preview, as below. None: `No previews.` Exit 0 |
| `apptoria preview T-0042` | Header `Previews of T-0042 (per_milestone): 2 running, 1 stopped`. Lines: `P2  I2  running  http://localhost:4301  a1b2c3d  2026-12-08 10:14  Create orders`. A stopped one shows its reason and `restart: <prefix> preview T-0042 --open P1`; a failed one shows `failed (not_ready): <first line of the detail>`; a requested one with no runner shows `waiting for the runner`. Then `Note of P2: <path of what-to-test.md>` for the newest preview, and `Feedback: 1 waiting (P2/F1), 0 used`. No preview: `T-0042 has no previews (mode off).` Exit 0 |
| `--open P2` | Running under the live runner: `Opened http://localhost:4301 (P2 of T-0042)`. Not running: sets desired `running`, prints `Starting P2 of T-0042 ...`, waits up to `openWaitMs` for the row, then prints the `Opened` line. `--no-browser` prints `P2 of T-0042: http://localhost:4301` and starts no browser. Exit 0 |
| `--open`, refusals | No live runner: `Previews are served by the background runner, which is not running. Start it: <prefix> runner start`, exit 2. Removed: `P2 of T-0042 was removed (merged).`, exit 2. Start failed: `P2 of T-0042 did not start (not_ready): <detail>`, exit 2. Still starting after the wait: `P2 of T-0042 is still starting. Check: <prefix> preview T-0042`, exit 2. Browser command failed: the URL and `Open it by hand.`, exit 0. Unknown id: `T-0042 has no preview P9`, exit 1. Previews off (`previews.enabled` or `APPTORIA_PREVIEWS`): `Previews are off.`, exit 2 |
| `--stop [P2]` | Sets desired `stopped` (reason `operator`) for one preview, or for every running one of the task. `Stopped P2 of T-0042` or `Stopped 2 previews of T-0042`. With no live runner the rows are set `stopped` directly. Nothing to stop: `No preview of T-0042 is running.` Exit 0 |
| `--now` | Records the request and, when the task is not running and has a verified commit, records the preview at once in the foreground (5.3): `Preview P3 of T-0042 recorded for I2 at a1b2c3d. It starts in the background: <prefix> preview T-0042`. Task running: `T-0042 is building I3. The preview is made when I3 is verified.` No verified commit yet: `T-0042 has no verified increment yet. The preview is made when I1 is verified.` Exit 0. Task `done` or `cancelled`: `T-0042 is done; its previews were removed.`, exit 2. Previews off: exit 2 |
| `--feedback "<text>"` | `Feedback P2/F1 on T-0042 recorded.` plus one line by state: building or verifying: `It goes into the analysis when I3 is verified. The build does not stop.`; a human wait before the build ends (`awaiting_answers`, `plan_review`) or `blocked`: `It goes into the analysis when the next increment is verified.`; after the last increment: `T-0042 is past its last increment. The feedback stops an automatic merge; see <prefix> review T-0042`. Exit 0. Empty text or over 4,000 characters: exit 1. Task `done` or `cancelled`: `T-0042 is done. Create a new task for this change.`, exit 2. No preview: `T-0042 has no preview to comment on.`, exit 2 |

`--open` validates the URL against `^http://localhost:\d+(/[\w\-./]*)?$` before it hands it to the opener. `--json` prints the rows. The command takes the task lock only for `--now` on a task that is not running; while a worker holds the lock, `--now` leaves the request file and answers as above.

`latestVerified(ctx)` for `--now`: the newest `ci-report.json` with `passed: true` of any unit; its `headSha` is the pinned commit, and the increment is the unit's increment, or the last increment for a fix unit.

### 11.2 Other commands

| Command | Change |
|---|---|
| `apptoria task ... --previews <mode> [--every <n>]` | `<mode>` is one of the five. `--every` is required with `every_n_tasks` and refused otherwise (exit 1). The created line gains `previews: per_milestone` when the mode is not `off` |
| `apptoria status` | A block `Previews running` after `Waiting for you`: one line per running preview with the URL and `<prefix> preview T-NNNN`. The runner line gains `previews: 2 of 3` |
| `apptoria status T-NNNN` | The mode, each preview with status and URL, feedback waiting and used |
| `apptoria review T-NNNN` | Waiting feedback entries and the reject command (9.5); the blocker text when `feedback_pending` |
| `apptoria approve T-NNNN` | One line when feedback waits: `Feedback P3/F1 was not used.` The merge goes on |
| `apptoria runner status` | `Previews: 2 running (ports 4300, 4301)` |
| `apptoria runner stop` | After the stop line: `2 previews stopped with the runner.` |
| `apptoria doctor` | Previews on or off and why; the port range and the first free port; `maxRunning`; the browser command of this platform and whether it was found; previews waiting for cleanup with no runner; ports of the range that answer with no live runner |
| `apptoria config` | The `previews` block and the provider and model of `previewNote` |
| `apptoria cost` | Unchanged; the note appears under machine `previewNote` |
| Hints (`hints.ts`) | For a task with a running preview: `preview T-NNNN --open Pn`, then `preview T-NNNN --feedback "<text>"` |

Help text (`run.ts`) gains `preview` and the two `task` flags. `.env.example` gains `APPTORIA_PREVIEWS`. The `Orchestrator` API gains `requestPreview(tenantId, taskId, by)` and `addPreviewFeedback(tenantId, taskId, input)`.

### 11.3 Notices

| Level | When | Text |
|---|---|---|
| `info` | A preview answered for the first time | `Preview P2 of T-0042 is ready: http://localhost:4301 (I2: Create orders). What to test: <the first three step titles, joined>. Note: <path>. Open it: <prefix> preview T-0042 --open P2. Comment: <prefix> preview T-0042 --feedback "<text>"` plus, when one was evicted, ` P1 of T-0040 was stopped to make room.` |
| `warn` | A preview failed to start, once per preview | `Preview P2 of T-0042 did not start (<reason>): <one line>. The task continues. Retry: <prefix> preview T-0042 --open P2` |
| `warn` | A running preview's process ended | `Preview P2 of T-0042 stopped: the app exited (code 1). Restart: <prefix> preview T-0042 --open P2` |
| `info` | A preview was recorded and no runner is live | 5.3, step 7 |
| `info` | The runner started and found previews of an earlier runner | `2 previews of T-0042 stopped with the runner. Restart one: <prefix> preview T-0042 --open P2` (one per task) |
| `info` | Feedback went to the analysis | `T-0042: feedback P2/F1 goes into the analysis (round 2). The plan is updated; you are asked only if the scope changes.` |
| `warn` | A preview could not be recorded | `Preview of T-0042 was not recorded: <message>. The task continues.` |

Notices are internal (the Operator's terminal and the runner's notice file). The browser is never opened by a notice.

As built (WP8):
- `preview-command.ts` is the only CLI file that names `UrlOpener` (O13); the read-only views it shares with `status`, `review`, `approve`, and `runner` are in `preview-view.ts`. `--open` sets desired `running` and `lastOpenedAt` in one compare and set, so a supervisor that acts at the same moment is never overwritten; a row that is already served only gets `lastOpenedAt`.
- `--now` for a unit and commit that already have a preview (design 5.3 step 1 returns that row) prints `Preview P2 of T-0042 already exists for I2 at a1b2c3d (<status>). Open it: <prefix> preview T-0042 --open P2` instead of "recorded", because nothing new starts.
- `--stop` sets desired `stopped` only for a row the live runner serves (`running` or `starting`); a row nothing serves (no live runner, a `requested` row, or a stopped or failed row whose `--open` is pending) is set `stopped` directly (a failed row keeps `failed`). `--stop Pn` takes the preview id as the second positional, since a flag cannot have an optional value.
- `status T-NNNN` shows the previews block when the mode is not `off` or the task has preview rows. `doctor` names the browser command as the Operator knows it (`start` on Windows, else `open` or `xdg-open`), checks the port range only while previews are on, and adds the proxy warning of section 14.
- `review` rewrites `previews/feedback-pending.txt` (one paragraph per waiting entry, so `reject` makes one change of each) every time it shows waiting feedback. A `reject` with that file does not mark the entries used, so the fix round waits at `human_review` again and `approve` prints that the feedback was not used; the Operator decides.
- The feedback notice reads `Feedback P2/F1 goes into the analysis (round 2). ...`: the terminal and the runner already put `T-0042: ` in front of every notice.
- The ready, failed, and exit notices come from the runner, so they go to its notice file (`apptoria runner logs --notices`), not to the terminal that ran the task.
- `examples/fake-run/preview` (scripts and app) is committed with WP8 because X5 and X6 use it.

---

## 12. Cost controls
- One model call per preview: the note, under its own cap ($0.25, effort `low`), the task budget, and the daily cap, through `gate` and `runMachine` unchanged. Expected well under $0.10 each; three previews of a `per_milestone` task add less than $0.30.
- No budget, a deferral by the daily cap, or a failed step: the code note, at no cost, and the task goes on.
- No model security review (the Operator's decision), so the estimate of `docs/previews.md` ("under $0.50 per preview") no longer applies in phase 1.
- Feedback costs one analysis round and one plan step, as a plan refinement does today. Feedback given on several previews is taken together at one boundary, ten entries at most.
- Everything else is code: the due rules, the checks, the supervisor, the cleanup.
- Machine load: one start at a time; at most 3 apps running; at most 6 preview worktrees on disk.

---

## 13. Concurrency and failure analysis

| Situation | What happens |
|---|---|
| The worker dies after the row was created and before the note | The rerun finds the row in `preparing` and writes the note; no second preview (the row is found by unit and commit) |
| The worker dies after the note and before the move | The rerun finds the row past `preparing`, returns it, and advances |
| The runner dies while a preview starts | The row stays `starting` under a dead runner; `startup()` of the next runner kills the pid when one was recorded and marks it stopped |
| The runner is killed hard while previews run | Orphan processes may hold ports until the next runner starts; `doctor` shows them; `startup()` kills them |
| The PC reboots | Rows say `running` with pids from before the boot; `startup()` does not kill by pid (`beforeBoot`) and marks them stopped |
| Two commands ask to open two stopped previews | Both set desired `running`; the supervisor starts them one after the other |
| A fourth preview starts | The oldest running one is stopped (`evicted`) first; the ready notice names it |
| The port is taken between the check and the app's bind | `port_busy`, one retry on the next free port |
| No port of the range is free | `no_free_port`, class environment, one notice; the task goes on |
| The app starts and then crashes | `stopped` with `exited`, one notice; `--open` starts it again |
| The task merges while a preview starts | `markPreviewsRemoved` sets desired `removed`; the supervisor finishes or fails the start, then removes it in the next tick |
| The task merges with no runner live | Rows without a worktree become `removed` at once; the others are removed when a runner starts; `doctor` counts them |
| The worktree folder cannot be deleted on Windows | `remove` answers false; retried each tick, then hourly; the row is not `removed` until it worked |
| The pinned commit is gone (a branch deleted by hand) | `commit_missing`, class environment |
| Feedback is added while the worker verifies an increment | It is read at the boundary or at the next one; an entry is taken exactly once (`consumedFeedback`) |
| The analysis after feedback fails | The task blocks at `analyzing` like any failed analysis; `resume` retries; `feedbackResume` is still in the run state |
| The updated plan changes a built increment | `validatePlan` rejects it; one retry; then the task blocks with the validation message |
| The Operator runs `--now` while the worker runs the task | The request file waits; the preview is made at the next verified unit |
| Previews are off in the environment of the runner but on in the terminal | Each process follows its own setting: the worker records none, the supervisor starts none. `doctor` prints the setting of the process that runs it |
| A restored backup | Rows exist, worktrees and processes do not; `startup()` marks them stopped; `--open` prepares them again |

---

## 14. Security

- **Local only.** The app gets `HOST` and `HOSTNAME` `127.0.0.1`, the readiness check uses `127.0.0.1`, and a preview that answers on another address of the machine is stopped (`not_loopback`). Nothing is deployed, tunneled, or pushed. No code in this milestone imports `ProjectPublisher`; the import-boundary test of milestone 3 still covers it.
- **No real secrets.** The preview worktree is a fresh checkout: untracked files such as the product's `.env` are not in it. Tracked secret files are deleted from the worktree before anything runs. The Operator's secret values and common key patterns in the task's changes fail the preview. The environment is the allowlist of `scrubbedEnv`: no `ANTHROPIC_*`, no token, none of the `APPTORIA_*` variables.
- **What the allowlist still passes**, as for verification since milestone 1: `PATH`, the user profile and app data folders, the temp folder, the locale, and proxy variables. The package manager needs them. A proxy URL with credentials in `HTTPS_PROXY` would reach the app; `doctor` warns when a proxy variable holds a user name.
- **Code written by the builder runs on the Operator's PC** when a preview starts, as it already does when verification runs the tests, with the same environment and the same rights of the Operator's user account. A preview adds a long-lived process and a listening port on loopback. There is no model security review before it (the Operator's decision for phase 1); the security reviewer still reviews the whole change before any merge. Residual risk: code that reads the Operator's files or calls the network while the preview runs. It is the risk verification already carries, for a longer time.
- **Sample data is the product's**, made by the seed script from fictional values. The factory copies no data into a preview. The plan and builder prompts say "never real data".
- **Commands** come from `brain/factory.json` (which no agent can write) and from script names, never from model output or from feedback text. The URL handed to the browser command is built by code and matched against a fixed pattern.
- **Client output.** One client artifact is added: `what-to-test.md`. It passes `assertClientSafe` before it is written, the machine's output is validated with the leak filter, and the fallback texts are fixed and tested. It holds no URL, command, path, or name of a tool or model. The `PREVIEW.md` excerpt is included only when it passes the filter on its own. The banner label is built by code. `preview.json`, `history.jsonl`, `server.log`, feedback, and every notice are `internal`.
- **Feedback is data.** It reaches the Supervisor inside the existing `<feedback>` block, with the rights of a refinement typed by the Operator: the plan approval rules, the frozen built increments, the reviews, and the risk gate all apply to what comes of it. A scope change waits for the Operator.
- **Inside the factory folder** (decision 0015). New writes: preview worktrees under `<home>/worktrees`, worktree entries in the product repo's `.git` (as for task worktrees), and dependency folders inside those worktrees. Ports 4300 to 4399 on loopback are used; `doctor` says so.
- **Who starts processes that outlive a task**: only the supervisor, only for a preview row, only with the start command of 7.1. A test pins that `PreviewHost.start` is referenced only in `preview/supervisor.ts`.

---

## 15. Test plan (no API key, Linux and Windows)

Helpers: the orchestrator test harness gets a default `previewNote` handler (one step, no limitation) and a `FakePreviewHost` (records calls; `start` answers with a scripted result and a handle whose exit the test controls). `previewRepo()` creates a temporary product: `package.json` with scripts `test` (`node --test`), `preview` (`node server.js`), and `seed:preview` (`node seed.js`); `server.js`, a server on `node:http` that listens on `PORT` at `127.0.0.1` and answers with the label from `APP_PREVIEW_LABEL` and the content of `content.txt`; `seed.js`, which writes `data.json`. It needs no install. Tests of milestones 1 to 5 keep their end states: their tasks have previews off.

**core**
- K1 `previewDue`: one case per rule 1 to 7 and their order (a request wins in mode `off`; a fix unit is due only with a request; `per_milestone` skips an increment that is not usable; `daily` with a preview yesterday and one today; `every_n_tasks` below and at `n`, and never before the last increment).
- K2 `PreviewSchema`, `PreviewFeedbackFileSchema`, `PreviewRequestSchema` bounds; the URL pattern refuses another host, a query string, and `https`.
- K3 `resolvePreviewConfig`: the flag over the product over the kind default; `every_n_tasks` without `n` is rejected. The `brain/factory.json` `preview` block (unknown keys rejected, the prefix pattern). The config `previews` block, `maxWorktrees < maxRunning` rejected, a reversed port range rejected. `APPTORIA_PREVIEWS` values.
- K4 `resolvePreviewCommands`: the order of each table row of 7.1; `sampleData` for the three cases; the four package managers.
- K5 `checkPreviewSource`: `.env`, `.env.local`, and a key file are listed for deletion and `.env.example` is not; a secret value and a key pattern in the patch fail with the file name and without the value; a clean patch passes.
- K6 `previewLabel` in both languages; `previewEnv` holds the six variables and their prefixed copies and no `APPTORIA_` or `ANTHROPIC_` name.
- K7 `pickPort`: the preferred port when free, the lowest free port otherwise, undefined when the range is taken.
- K8 `renderFallbackNote` and `renderWhatToTest`: both languages; the three sample data sentences; no URL; both pass `assertClientSafe` with the config's model ids and providers as extra terms; a `PREVIEW.md` excerpt that fails the filter is left out.
- K9 `frozenIncrementProblems` and `specScopeChanged`: a built increment removed, moved, renamed, or with another criteria list; a reworded criterion of a built increment; scope, out of scope, criteria, increment count, sensitive areas, and stack each make the scope changed; a new description of an increment that is not built does not.
- K10 `feedbackPlanReasons`: an already approved `new_project` is dropped; a new `auth` stays; `feedback_changes_scope` is added only with a changed scope. `renderFeedbackForAnalysis` keeps the texts verbatim and names the built increments.
- K11 `classifyFailureRecord`: D10, E4, and G6, one case per code. The gate text of `feedback_pending` passes `assertClientSafe`.

**machines**
- A1 `previewNoteCall`: no tools, no tool server, `step: "preview_note"`, the wire schema from `WIRE_SCHEMAS`; the prompt holds the criteria texts and the titles of the increments not built; it holds no absolute path and no brain text.
- A2 `validatePreviewNote`: every error of 8.2, one case each; through `runMachine` with the fake engine a rejected answer is retried once and a second rejection fails with cause `model_output`.
- A3 the plan prompt holds the built-increments block when `built` is set and not otherwise, and the previews sentence when the task has previews on; `validatePlan` returns the frozen problems as errors.
- A4 the builder prompt holds `PREVIEW_CONVENTION` for an increment unit of a task with previews on, and not for a fix unit or with previews off.
- A5 prompt snapshot tests and `PROMPT_VERSION` change detection for the note, the plan, and the builder.

**adapters**
- Q10 migration 6 from a milestone 5 database file: the table exists and existing rows are untouched. `SqlitePreviewStore`: ids `P1`, `P2` per task and independent per task; `find` by unit and commit; `update` refuses a stale expected status; `setDesired` never changes a removed row; `setDesiredForTask`; the product counter.
- G11 `ensureSnapshot`, `removeSnapshot`, and `listFiles` in a real temporary repo, on both platforms: a detached worktree at the commit beside the task worktree; a second call returns it; an unknown commit throws; the task branch can be deleted with `git branch -d` after a merge while the snapshot exists; removal with a `node_modules` folder inside.
- H1 `LocalPreviewHost` with `previewRepo()`: `prepare` and `start` give a URL that answers with the label and the pinned content while the task worktree has newer content; `seed` ran once and is skipped with `prepared: true`; `stop` frees the port; `remove` deletes the folder.
- H2 the same start through a shell command chain (`npm run`-like wrapper script) is ended completely by `stop` on both platforms (the port is free afterwards).
- H3 failures: no start command; a start command that exits (`start_failed`); a server that never answers (`not_ready` after a short timeout); a taken port (`port_busy`, then success on the next port); a full range (`no_free_port`); a failing seed (`seed_failed`); a server bound to the unspecified address on a machine with a non-internal address (`not_loopback`; skipped with a notice where the CI machine has none).
- H4 the environment the app saw (the test server writes its environment to a file): the `APP_PREVIEW` variables, `PORT`, `HOST`; no `ANTHROPIC_API_KEY`, no `GITHUB_TOKEN`, and no `APPTORIA_HOME` although the test process had them set.
- H5 `startDevServer` keeps its behavior for the screenshot capturer (the existing tests pass) and writes the log file when asked.
- H6 `UrlOpener` builds `cmd /c start "" <url>` on Windows, `open <url>` on macOS, and `xdg-open <url>` on Linux (the spawn is injected), and refuses a URL that does not match the pattern.
- `SCRIPT_KEYS` accepts `previewNote`.

**orchestrator**
- O1 the Done criterion (section 16).
- O2 the handler never blocks: a note step that fails, a note that fails the leak filter, a store that throws on create, and a spent budget each leave the task moving to the next increment; the first two leave a preview whose note has `source: "code"`.
- O3 re-entrancy: kill after the row was created (the rerun writes the note and makes no second row); kill after the note (no second model call); kill between the run state and the move in each branch of `advance`.
- O4 modes: `off` makes no preview and no `previewing` transition; `on_demand` makes one only after `requestPreview`; `daily` makes one for the first verified increment of a day and none for the second (fake clock), then one after midnight; `every_n_tasks` with `n = 2` previews the last increment of the second task of the product and none of the first; `per_milestone` skips an increment with `usable: false`.
- O5 switches: `previews.enabled: false` and `env.previewsOff` make no preview in any mode, with or without a request.
- O6 `requestPreview` on a task that waits at `human_review`: the preview is recorded in the foreground for the newest verified commit, a fix round included; on a running task the request file is used at the next verified unit.
- O7 feedback with increments left: feedback on P1 added while I2 builds goes to the analysis when I2 is verified; the plan step gets the built increments; a plan with the same scope is approved automatically and I3 builds next; I1 and I2 are not built again (no new builder request for them).
- O8 feedback that changes the scope: the updated plan adds an acceptance criterion and an increment I4; the task waits at `plan_review` with the reason `feedback_changes_scope`; after `decidePlan` approved, I4 builds; `refine` keeps the cursor; a `new_project` task with an unchanged scope does not wait.
- O9 a plan that changes a built increment is rejected by validation, retried once, and then blocks at `analyzing`; `unblock` runs the analysis again with the same feedback.
- O10 late feedback: an entry added after the last increment was verified makes the gate `action_required` with `feedback_pending`, the task waits at `human_review`, and the same task without the entry merges on its own.
- O11 cleanup: a merge and a cancel set every preview of the task to desired `removed`; rows without a worktree are `removed` at once; the learning step records one `preview_failed` failure record per failed preview with the class of 3.5 and sets `failure_recorded`.
- O12 `unblock` of a task blocked from `previewing` goes to `verifying`, reuses the report, and ends at the next state without a second preview.
- O13 import boundary: `PreviewHost.start` is referenced only in `preview/supervisor.ts`; `UrlOpener` only in `cli/src/preview-command.ts`.

**supervisor** (orchestrator tests with `FakePreviewHost` and a fake clock)
- S1 a requested row is prepared, checked, started, and notified once; `preview.json` and `history.jsonl` are written; a second tick does nothing.
- S2 one start at a time: two requested rows start one after the other.
- S3 the limit: with three running, a fourth start stops the one with the oldest `started_at` (`evicted`) and the notice names it; setting it to desired `running` again evicts the next oldest.
- S4 a failed start of each reason: status `failed`, desired `stopped`, one `warn` notice, no retry on later ticks; `--open` (desired `running`) tries again and sends no second notice.
- S5 an exit of a running preview: `stopped` with `exited` and one notice.
- S6 `shutdown()` stops everything, marks it `runner_stopped` with desired `stopped`, and leaves `requested` rows as they are; `startup()` of a new supervisor kills a live recorded pid, does not kill one from before the boot, marks both stopped, and sends one notice per task.
- S7 removal: desired `removed` stops, removes the worktree, and marks `removed`; a `remove` that answers false is tried again; a row past `expires_at` and a row of a `done` task are removed by the hourly pass (fake clock at 14 days and one second).
- S8 the disk limit: a seventh worktree deletes the worktree of the oldest stopped preview, which is prepared again when it is opened.
- S9 the source check: a tracked `.env` is deleted from the worktree and the check is `fixed`; a secret value in the patch fails with `secret_in_source` before any command runs.
- S10 the runner loop calls `tick()` every tick and `shutdown()` before the runner is marked stopped; a throwing `tick()` does not stop the loop.

**cli, in process**: `preview` list for no previews, mixed statuses, and a dead runner; `--open` for a running preview, a stopped one (waits for the row), every refusal of 11.1, and `--no-browser`; `--stop` for one and for all; `--now` in the three situations; `--feedback` and `--feedback-file` for each state line, the length limit, and a finished task; `task --previews` and `--every` with their usage errors and the product default from `brain/factory.json`; the `status` block; `review` and `approve` lines for waiting feedback; `doctor` and `config` lines.

**cli, child processes** (need `dist`; required when `CI` is set; temp `APPTORIA_HOME`, fake engine)
- X5 the Done criterion through the real CLI on both platforms: the steps of the smoke (section 17, steps 2 to 6) with `examples/fake-run/preview`, with `--no-browser`; assert three URLs that answer with three different contents and the label, the feedback text in `00-analysis/round-2/input.json`, and that `runner stop` frees the three ports.
- X6 restart: after X5's previews run, `runner stop`, `runner start`, the list shows them stopped, and `preview --open P2 --no-browser` prints a URL that answers.

**engine, real binary against the mock API** (skipped without the binary, as today)
- E9 `previewNoteCall` built from a fixture runs through the Claude engine against the scripted mock API: the request offers the structured answer and no tool, the answer parses, and `step: "preview_note"` is in the meta.

CI stays as it is. No test contacts a model provider or GitHub. No test opens a browser.

---

## 16. The Done criterion as an end-to-end test (O1)

"A three-increment task with `per_milestone` produces three usable URLs (P1, P2, P3) and a comment on P2 reaches the analysis."

Setup: `previewRepo()`; the real `LocalGitProjectHost`, `SqlitePreviewStore`, and `LocalPreviewHost`; a `PreviewSupervisor` whose `tick()` the test calls; the fake engine. The task has kind `new_project`, so its mode is `per_milestone` by default. The script: an analysis with no question; a plan with three increments I1, I2, I3, each `usable: true` with one acceptance criterion; three builder steps that each write `content.txt` (`one`, `two`, `three`) and commit; three `previewNote` answers; then a second analysis and a second plan for the feedback round (the same three increments plus I4 with a new criterion), a fourth builder step, a fourth note, and the review, approval, and risk answers the harness already defaults.

Steps and assertions:
1. Create the task and approve the plan (`new_project` needs it). Drive with `shouldContinue` returning false once the task is `building` with `incrementIndex: 2`.
2. The transitions so far include `verifying -> previewing -> building` twice. Rows P1 and P2 exist with status `requested`, commits equal to the `headSha` of the reports of I1 and I2, and `what-to-test.md` files that pass the leak filter.
3. Call `tick()` and `idle()` until P1 and P2 are `running`. `GET` both URLs: P1 answers with `one`, P2 with `two`, both with the label `Preview, not the final version - T-0001 P1 - <date>` and `... P2 ...`, while `content.txt` in the task worktree is about to become `three`. Two `info` notices carry the URLs.
4. `addPreviewFeedback(task, { previewId: "P2", text: "Orders need a delivery date", by: "operator" })`. `previews/P2/feedback.json` holds `F1`.
5. Drive on. I3 is built and verified; the task goes `verifying -> previewing` (P3 is recorded) and then `previewing -> analyzing` with the note that names `P2/F1`. `run.json` has `consumedFeedback: ["P2/F1"]` and `feedbackResume: { builtCount: 3 }`.
6. The analysis request of round 2 (captured by the fake engine) contains `Orders need a delivery date` inside the feedback block, and `00-analysis/round-2/input.json` has it under `pendingFeedback`. This is "a comment on P2 reaches the analysis".
7. The plan request contains the built-increments block with I1 to I3. The task stops at `plan_review` with the reason `feedback_changes_scope`. No builder request was made for I1 to I3 again.
8. Call `tick()` until P3 is `running`: `GET` answers with `three`. Three URLs answer at the same time with three contents: "three usable URLs".
9. Approve the plan. I4 is built and verified, P4 is recorded, and starting it stops P1 (`evicted`): P1's URL no longer answers and the ready notice of P4 names P1.
10. Drive to the end. After the merge every preview of the task has desired `removed`; one more `tick()` leaves no preview worktree, no listening port of the range, and four rows with status `removed`.

X5 repeats steps 1 to 8 through the real CLI and the daemon.

---

## 17. Smoke procedure on the Operator's Windows PC

Run from the factory folder in PowerShell. Test apps live in `..\testing-ground`. This milestone installs nothing new. The factory writes outside its folder only where a step says so: the test repo (step 2) and the commits, hooks, and worktree entries in it. It listens on ports 4300 to 4399 of `localhost` only.

1. Update and check, no key needed:
   ```powershell
   corepack pnpm apptoria runner stop
   git pull
   corepack pnpm install
   corepack pnpm build
   corepack pnpm apptoria doctor
   ```
   Expected: `doctor` is ready and prints `Previews: on, ports 4300-4399 (first free 4300), at most 3 running` and the browser command `start`.
2. A test product (no cost, no network): copy the example app and make it a repository.
   ```powershell
   $env:APPTORIA_HOME = ".apptoria\preview-dry"
   $env:APPTORIA_AGENT_RUNNER = "fake"
   Copy-Item -Recurse examples\fake-run\preview\app ..\testing-ground\preview-app
   git -C ..\testing-ground\preview-app init -b main
   git -C ..\testing-ground\preview-app add -A
   git -C ..\testing-ground\preview-app commit -m "chore: start"
   corepack pnpm apptoria runner start
   ```
3. A three-increment task. The first script builds I1 and I2 and makes I3 fail its tests, so the task stops and leaves time to look:
   ```powershell
   $env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/preview/script-1.json"
   corepack pnpm apptoria task "an order list in three steps" --repo ..\testing-ground\preview-app --kind new_project --foreground --no-input
   corepack pnpm apptoria plan T-0001 --approve --foreground
   corepack pnpm apptoria preview T-0001
   ```
   Expected: the task ends `blocked` at I3 (the script makes it fail on purpose). Two notices `Preview P1 of T-0001 is ready: http://localhost:4300 ...` and `P2 ... 4301`. The list shows both `running`.
4. Look at them:
   ```powershell
   corepack pnpm apptoria preview T-0001 --open P1
   corepack pnpm apptoria preview T-0001 --open P2
   git -C ..\testing-ground\preview-app worktree list
   ```
   Expected: the browser opens each URL; P1 shows step one, P2 shows steps one and two; both show the banner `Preview, not the final version - T-0001 P1 - <today>`. The worktree list shows the task worktree and two detached preview worktrees under `.apptoria\preview-dry\worktrees`.
5. Comment on P2 and let the task go on with the second script:
   ```powershell
   corepack pnpm apptoria preview T-0001 --feedback "Orders need a delivery date" --on P2
   $env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/preview/script-2.json"
   corepack pnpm apptoria resume T-0001 --foreground --no-input
   corepack pnpm apptoria plan T-0001 --show
   ```
   Expected: `Feedback P2/F1 on T-0001 recorded.` After `resume`: I3 is verified, the notice for P3 arrives, then `T-0001: feedback P2/F1 goes into the analysis (round 2)`, and the task waits for you with an updated plan that has a fourth increment and the reason that the feedback changes the scope. `preview T-0001` shows P1, P2, P3 running. This is the Done criterion.
6. Limit, restart, and cleanup:
   ```powershell
   corepack pnpm apptoria plan T-0001 --approve --foreground
   corepack pnpm apptoria preview T-0001
   corepack pnpm apptoria runner restart
   corepack pnpm apptoria preview T-0001
   corepack pnpm apptoria preview T-0001 --open P4
   corepack pnpm apptoria cancel T-0001
   corepack pnpm apptoria preview
   corepack pnpm apptoria runner stop
   Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
   corepack pnpm apptoria hooks install --all
   ```
   Expected: after the approval P4 starts and P1 is stopped to make room; after the restart every preview is `stopped (runner_stopped)`; `--open P4` starts it again in seconds; after the cancel `apptoria preview` prints `No previews.` within a few seconds and the preview worktrees are gone. (If the scripted task merges before you cancel, the previews are removed by the merge instead.)
7. Real run, small and bounded (optional, needs the API key; expect $4 to $8):
   ```powershell
   corepack pnpm apptoria runner start
   corepack pnpm apptoria new preview-real --stack web --dir ..\testing-ground\preview-real
   corepack pnpm apptoria task "a to-do list: first show a list with sample items, then add items, then mark them done" --repo ..\testing-ground\preview-real --kind new_project --budget 8
   ```
   Approve the plan when asked. Expected: one notice per increment with a URL; each opens with `--open`, shows the banner and sample items, and the note reads like instructions for a person. Report: the time from "increment green" to the ready notice (the install), the size of one preview worktree, whether `next dev -H 127.0.0.1` passed the loopback check, the cost of `previewNote` in `apptoria cost --by machine --period today`, and whether a comment given on P1 changed what was built next.

---

As built (WP9): `examples/fake-run/README.md` (Preview section) is the procedure to run. It differs from the steps above in four places: `APPTORIA_FAKE_SCRIPT` is set before `runner start` (in a fake session every factory process, the runner included, builds the whole factory and refuses to start without a script); the ready notices are read with `runner logs --notices`, because the runner sends them; step 6 adds a late comment and `review` before the restart; and the test repo's merge hooks are removed at the end, as in the other smokes. The scripted task stops at `human_review` (risk medium by the rules), so the cancel, not a merge, removes the previews.

## 18. Draft decision record

`brain/decisions/0025-local-previews.md`, status `proposed` until the Operator accepts it. Its text is in that file; in short: local previews served by the runner from a pinned worktree, code checks instead of a model review in phase 1, conventions for sample data and the banner, a limit of three, feedback through the existing "keep refining" path, and the `PreviewHost` port for phase 2.

---

## 19. What does not change

- The states (none is added), leases, the task lock, the worker, hand-off, housekeeping jobs, and the crash limit. The runner loop gains two calls.
- The builder's guard and every policy. No agent gets a new tool. The note machine has no tool and no brain.
- Verification, the reviewers, the approver, the risk rules and the classifier, the merge path, the merge hooks, learning, and brain changes. The risk gate gains one blocker.
- The analyze prompt and `validateAnalysis`: feedback uses the existing block.
- `apptoria plan`, `answer`, `review`, `approve`, `reject`: same commands, flags, and exit codes; `review` and `approve` print extra lines.
- Screenshots for the reviewers: `startDevServer` keeps its behavior for them, and they still run in the task worktree.
- The budget rules, the daily cap, the retry rule of decision 0018, the spend ledger, backup (previews are not backed up beyond their run folder files; worktrees are rebuilt), and publish.
- Dependencies, the Dockerfile, and CI.

---

## 20. Risks and the phase 2 and 3 check

| Risk | Mitigation |
|---|---|
| A preview shows the wrong code (the builder keeps writing) | Its own worktree, pinned at the verified commit; H1 and O1 assert the content |
| Builder-written code runs long on the Operator's PC | Scrubbed environment, loopback only, secret checks, the same rights verification already has; stated in section 14 |
| The app binds to every interface | `HOST` variables, the loopback check, the convention, a guidance failure that becomes a lesson |
| Orphan servers after a hard kill of the runner | `startup()` kills by recorded pid with the boot rule; `doctor` shows answering ports |
| Disk use: one dependency folder per preview | `maxWorktrees`, removal on merge, cancel, and after 14 days; the smoke reports the size |
| The install makes the first URL slow | It runs in the runner, not in the worker; the build goes on; restarts skip it |
| Windows cannot delete a worktree while files are open | Stop first, wait for the port, retry, and keep the row until it worked |
| Feedback derails a build | Built increments are frozen by validation; a scope change waits for the Operator; ten entries per boundary |
| Feedback is silently lost at the end | It stops automatic merge and is shown by `review` and `approve` |
| The note leaks internals | Validation with the leak filter, client artifact write, code fallback, no brain in the prompt |
| A product without the convention | The preview still starts with `ui.start` or `dev`; the note says there is no sample data; the builder block adds the convention in the next increment |
| The last preview disappears minutes after it is announced | Stated (open point 2); `--now` before the merge, or the task switch `--no-auto-merge` |
| Scope against the 3 to 4 days | WP7 (feedback) is the largest; `daily` and `every_n_tasks` are two table rows; the late-feedback analysis stays out |

Does this force a redesign in phase 2 or 3? No:
- `PreviewHost` has the shape of a hosting provider: `prepare` (upload the pinned source), `start` (deploy, return a URL), `stop`, `remove`. `LocalPreviewHost` is one implementation; `PreviewSchema.host` already names which one served a preview, and the URL pattern is the only local assumption in the schema (it widens to the provider's host).
- The supervisor acts on rows with a desired state. In phase 2 the same rows live in Postgres and the supervisor runs in the orchestrator container; nothing in it assumes child processes except through the host.
- The model security review returns for hosted previews as one step in `startOne` (6.4, step 5), before anything leaves the machine.
- The note is already a client artifact, so the Operator can pass it to a Client unchanged; feedback entries already carry a `role` (`operator`, `client`, `user`) and enter through one function, which a portal or a chat calls in phase 3.
- The due rules, the feedback path, and the plan rules do not know where a preview runs.
- The banner convention does not depend on the host: the hosted app gets the same variables.

---

## 21. Implementation plan: work packages in order

One PR, one commit (or a short series) per work package. Gate after every package, from the factory folder: `corepack pnpm lint`, `corepack pnpm typecheck`, `corepack pnpm test`, all green on Linux and Windows, plus the named tests. Do not start a package while the previous gate is red. Estimate: 3 to 4 days.

**WP1. Core schemas and pure rules** (sections 3, 5.1, 7.1, 7.4, 8.3, 9.3, 10.1)
`core/src/preview.ts` (schemas, `previewDue`, `resolvePreviewCommands`, `checkPreviewSource`, `previewLabel`, `previewEnv`, `pickPort`, the two note renderers, `renderFeedbackForAnalysis`, `PREVIEW_DEFAULTS`); `resolvePreviewConfig`; `frozenIncrementProblems`, `specScopeChanged`; the config, environment, and `brain/factory.json` blocks; `Step`, `RunState`, `ApprovalReason`, `GATE_BLOCKERS`, the failure kind and rules; `SECRET_PATTERNS` moved to core; the port types in `ports.ts`.
Gate: K1 to K11; every existing test green. Pure code only.

**WP2. Store and git** (3.1, 6.2)
Migration 6; `SqlitePreviewStore`; `ensureSnapshot`, `removeSnapshot`, `listFiles` in `LocalGitProjectHost`.
Gate: Q10, G11 on both platforms. If G11 fails on Windows, stop and report before going on.

**WP3. Local preview host** (section 7)
`startDevServer` options; `free-port.ts`; `LocalPreviewHost`; `UrlOpener`; the `previewRepo()` helper.
Gate: H1 to H6 on both platforms. If H3's loopback case cannot be made reliable on Windows, report it; `requireLoopback` then warns on Windows instead of failing.

**WP4. Note machine and prompts** (section 8, 10.2)
`preview-note/` (schema, prompt, validate); `WIRE_SCHEMAS`; `SCRIPT_KEYS`; the builder block; the plan prompt's two additions and `validatePlan`'s frozen check.
Gate: A1 to A5, E9 (where the binary is present).

**WP5. Recording previews in the task flow** (sections 4, 5, 6.6)
`publishPreview`, `afterGreen`, `advance` (without the feedback branch), `handlePreviewing`, the edges, `HANDLERS`, `unblock`, `createTaskImpl` with the mode, `requestPreview`, `markPreviewsRemoved` in the merge and cancel paths, `recordPreviewFailures` in the learning step, the harness defaults.
Gate: O2 to O6, O11, O12. After this package a task records previews and notes; nothing serves them yet.

**WP6. Supervisor and runner wiring** (section 6)
`PreviewSupervisor`, `FakePreviewHost`, the loop calls, `runner-command.ts` and `compose.ts` wiring, `runnerLive`.
Gate: S1 to S10, O13. After this package the first half of the Done criterion holds: three URLs.

**WP7. Feedback** (section 9)
`addFeedback`, `pendingFeedback`, `sendFeedbackToAnalysis`, the feedback branch of `advance`, the plan step's frozen increments, `feedbackPlanReasons`, `resumeAfterPlan`, the `feedback_pending` blocker in `handleRisk`.
Gate: O7 to O10, then O1. This is the package that meets the Done criterion in tests. If it must be split: 7a taking feedback and the automatic approval (O7, O1 up to step 6), 7b the scope rule, the resume cursor, and the late case (O8 to O10, the rest of O1).

**WP8. CLI surface** (section 11)
`preview-command.ts`; `task --previews` and `--every`; `status`, `review`, `approve`, `runner status`, `runner stop`, hints, `doctor`, `config`, help.
Gate: the in-process CLI tests, X5, X6 on both platforms.

**WP9. Docs, template, example, decision**
`docs/previews.md` (the own worktree, no model review in phase 1, the product default in `brain/factory.json`, the conventions, the limit, the commands; the `notify` field is dropped); `docs/task-lifecycle.md` (the handler, the new arrows, feedback at an increment boundary, the run folder); `docs/architecture.md` (the flow diagram and row 4b: pinned worktree, code checks); `docs/operations.md` (a section "Previews": commands, the runner, ports, disk, cleanup, switches); `docs/build-plan.md` milestone 6 as delivered; README; `.env.example`; the web template convention and `brain/stacks/web.md`; `examples/fake-run/preview/`; draft decision 0025.
Gate: full suite on Linux and Windows CI, image job green, `scripts/check-text.mjs` green, then the Operator's smoke (section 17).

Milestone review before closing: confirm section 20's "no redesign" answers against the merged code, that `what-to-test.md` is the only new client artifact and passes the filter in every test, that no test or command opens a browser without `--open`, that a stopped runner leaves no listening port of the range, and that the Done criterion holds on the Operator's PC: three previews of a three-increment task open in the browser, and a comment on the second one shows up in the next analysis.
