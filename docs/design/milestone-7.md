# ApptorIA milestone 7 design: file turns, and syncing a task branch when the default branch moved

Base: branch `claude/milestone-7-1796733027`, on top of the milestone 6 branch (milestones 0 to 6; the milestone 6 pull request is not merged yet). Written after reading `docs/build-plan.md`, `docs/task-lifecycle.md`, `docs/operations.md`, `brain/decisions/0019`, `0022`, `0023`, `0025`, the designs of milestones 3, 4, and 6, and the code under `packages/`. Nothing was installed, run, or edited to produce this design.

Facts verified in the code (load-bearing for the sections below):
- `SpecSchema` (`core/src/spec.ts`) has `affectedFiles: z.array(z.string())` with no rule on the strings. The plan prompt (`machines/src/supervisor/prompt.ts`, `planInstructions`) says only "List affectedFiles from the repository: the files you expect to create or change." Nothing reads the list except the two plan renderers.
- Capacity is the count of live leases: `claimNext` (`adapters/src/sqlite/sqlite-task-store.ts`) refuses when `countLive >= maxActive` and picks only tasks with `dispatch = 'runner'`, a state in `RUNNABLE_STATES`, no live lease, and no `not_before` in the future, ordered by priority and creation time. `RUNNABLE_STATES` (`orchestrator/src/runner/runnable.ts`) is every state with a handler in `HANDLERS` minus `WAITING_STATES`. `drive` returns at once for a state with no handler. So a state with no handler never holds a lease and never takes a slot.
- The task worktree and branch are created during the analysis, not at the build: `handlers/analyzing.ts` calls `ensureWorkspace` (two call sites), and `LocalGitProjectHost.ensureWorkspace` runs `git worktree add -b <branch> <path> <defaultBranch>` at the default branch tip of that moment. `run.json` keeps `workspace.baseSha` from then on; `ensureWorkspace` in `context.ts` never refreshes it. A task that waits after its plan therefore starts its build from the default branch of the day it was analyzed unless code moves the branch.
- `handleBuilding` has a tripwire: it reads the default branch tip before and after the builder step and blocks the task with `Security: the default branch moved during the build` when the two differ, whoever moved it. An automatic merge of another task of the same product, or a brain change, during a builder run trips it today.
- `resumeAfterPlan` (`handlers/plan.ts`) is the one place where an approved plan moves to `building` (from `plan_ready` and `plan_review`); with `feedbackResume` (milestone 6) it continues after the built increments or goes to `reviewing`.
- `decideGate` (`core/src/risk-gate.ts`) adds the blocker `base_moved` when `upToDate` is false; `handleRisk` and `handleAutomerge` take `upToDate` from `ProjectHost.mergeReadiness` (the default branch tip is an ancestor of the reviewed head). `handleAutomerge` checks the gate again from fresh facts and, on any blocker, moves `automerge -> human_review`. Nothing between that check and `mergeAndClose` stops another process from moving the default branch.
- `mergeAndClose` (`handlers/merge.ts`) is the only task merge path: gate first (`gateAllowsMerge`: a successful check for exactly this head for the factory, an Operator approval of exactly this head for the Operator), then `ProjectHost.merge` (`git merge --no-ff` of the reviewed head in the tree that has the default branch checked out, or in a temporary merge worktree), then the worktree and branch removal and the move to `merged`. A conflict is aborted and reported as `refused: conflict`.
- `handleRisk` requires `verdict-<reviewRound>.json` to be an approval and treats the worktree head as matching only when it equals `verdict.headSha`; the risk record is reused only for the same round and head.
- `rejectNow` (`handlers/decision.ts`) shows how a round is opened without the approver: it writes `verdict-<N+1>.json` with `decision: "changes_requested"`, sets `reviewRound`, `fixRound`, and `cycleBase` to `N+1`, and moves to `building`; the fix unit `R<N+1>` builds, `handleVerifying` sends a green fix unit to `reviewing` with `reviewRound: unit.round + 1`. `builderUnit` (`handlers/building.ts`) turns a verdict change without a `findingId` into an `OperatorFixItem` only when `decidedBy` is `operator`.
- `handleVerifying` takes the start commit of a unit from the `headShaBefore` of the unit's first `02-build/<unit>-a<n>/input.json`, else from its `build-report.json`, and fails the `commit` check when no commit exists since then or the tree is not clean. `handleBuilding` skips the builder when a `build-report.json` exists for the unit and attempt.
- `discoverVerification` (`orchestrator/src/verify/discover.ts`) sets an install command only when `brain/factory.json` has `verify.install`, or when the package has dependencies and the worktree has no `node_modules` folder. The package manager comes from the lockfile on the task branch (`pnpm-lock.yaml`, `yarn.lock`, `bun.lockb` or `bun.lock`, else npm). `packageInstallCommand(pm, hasLockfile)` (`core/src/preview.ts`) gives the frozen install for a lockfile and `<pm> install` without one.
- `prepareBundle` (`handlers/reviewing.ts`) always builds the review diff from `ws.baseSha` to the worktree head; `changedSinceLastReview` is `host.changedFiles(ws, <previous bundle head>)`, or every file when the previous round has no bundle. `planReviewers` runs `security` and `code` every round.
- The builder's git allowlist (`hooks/src/bash-rules.ts`) has `status`, `diff`, `log`, `show`, `add`, `commit`, `restore`, `rm`, `mv`, `stash`, `reset`, `rev-parse`, `ls-files`, `blame`, `grep`, and `branch` (list only). `merge`, `rebase`, `checkout`, `switch`, `pull`, and `push` are refused. Rule B3 denies writes under `brain/`.
- Risk rule M3 (`core/src/risk-rules.ts`) makes any change to the dependency keys of a `package.json` medium risk, and rule H8 makes a change to `package.json` scripts high. Lockfile names are listed there and in `review/bundle.ts`.
- `ProjectLocks.acquire(ref, name, waitMs)` accepts only the name `"brain"`; `FsProjectLocks` builds the file name from the name, so a second name needs no new mechanism. `applyBrainChange` holds that lock while it commits on `factory/brain/T-NNNN` and merges it; a brain change touches only `brain/`.
- `LocalGitProjectHost` runs every git command with an empty folder as `core.hooksPath`, so the merge hooks of milestone 4 do not fire for commands the factory runs.
- `brain/factory.json` (`ProjectVerifyConfigSchema`, `core/src/project.ts`) is a strict object with `verify`, `commands`, `ui`, `risk`, `preview`, and `learning`. It has no stack key, and the web template does not write one.
- The last migration is 6. The `tasks.state` column has no `CHECK` constraint. `VerdictSchema.decidedBy` is `approver | rule | operator`. `MergeDecisionSchema.decision` is `approved | changes_requested | auto_merged`.
- `WAITING_STATES` is used by `runnable.ts`, by `handleExit` (the notice for a task that settled at a human wait), and by `cli/src/lease.ts` (handle only a human wait before a hand-off).

Not verified; each has a test or a smoke step that settles it:
- That `git merge --no-commit --no-ff` in a linked worktree leaves `MERGE_HEAD` in that worktree's own git folder and that a later `git commit` there concludes the merge with two parents, on Git for Windows (test TG3 on `windows-latest`).
- That `git commit` concluding a conflicted merge runs `pre-commit` and not `pre-merge-commit`, so the product's merge hook of milestone 4 does not refuse the builder's concluding commit (test TG4; if it does fire, the hook script gets one early exit for a merge whose `MERGE_HEAD` is the default branch).
- `git merge-file -p --union` with CRLF files on Git for Windows (test TG6).
- That `npm install` in a worktree whose `package.json` gained keys rewrites `package-lock.json` without touching `package.json`, offline, for `file:` dependencies, on both platforms (test TG7; the real smoke step 6 covers a registry dependency). The same for pnpm and yarn is covered only by the command table of 7.3 and the smoke.
- That `apptoria resume T-NNNN` continues a task in `building` whose dispatch is `manual` (named in the notice of 5.5; to be confirmed by the implementer, else the notice names the command that does).
- `cli/src/run.ts`, `cli/src/status.ts`, `handlers/approving.ts`, `handlers/closing.ts`, and the reviewer prompt were read for their structure, not line by line; call sites are named by function, to be confirmed by the implementer.

Decisions of the Operator that bind this design (they are not open): after the plan and before the build, code compares the plan's expected files with those of the other active tasks of the product, on exact paths, with a folder counting only when the plan names it; shared files do not count; an overlap waits its turn, first come first served, spends nothing, and takes no runner slot; when the task ahead reaches the default branch or is cancelled, the waiting task starts from the updated default branch with the same plan and a note of what changed, and is planned again only when code finds the plan no longer valid; only the Operator skips a turn; at merge time a moved default branch is synced (four cases, section 6) instead of handed to the Operator; shared files are a short list per product with defaults by stack profile, `package.json` is combined by keys, a lockfile is never merged and is regenerated, tests run again after a combine; the risk rules, the single merge function, the merge hooks, and "the factory never pushes" stay as they are; a synced head gets its own risk-gate check; no new dependency.

Open points for the Operator, with the default this design takes (details in the named sections):
1. The Operator's approval carries over a mechanical sync. `apptoria approve` on a change whose default branch moved syncs first; when the sync touched no file of the change (or only combined shared files), the tests pass, and the risk of the synced head is not higher than what the Operator approved, the change merges under that approval with the record naming both heads. Alternative: the task returns to `human_review` and the Operator approves a second time (6.8). This matters for the second Done criterion: adding a dependency is medium risk by rule M3, so both tasks need the Operator.
2. A task parked at `human_review` or `blocked` after its build started keeps its files. Tasks behind it wait until the Operator acts or skips the turn. `apptoria status` says who waits for you because of it, and a notice comes after 24 hours. Alternative: a parked task gives up its files after a time, which guarantees an integration round later (5.3).
3. A task that already builds never goes back to waiting. When preview feedback or a new plan adds files that another active task holds, the task goes on and the collision is handled at merge time, like a skipped turn (5.8).
4. The builder's tripwire changes: the default branch may move during a build when the factory or the Operator moved it forward. It still blocks the task when the branch went backwards or when a new commit on it was made with the builder's identity (5.9). Without this change two tasks of one product cannot run at the same time with automatic merge on.
5. Paths are compared without regard to letter case on every platform, so the result is the same on the Operator's Windows PC and on Linux (5.1).
6. Every build now starts from the current default branch when the task branch has no commit of its own, also for a task that did not wait (5.6). It is free and removes most merge-time syncs.
7. A change in the default branch that touches only `brain/` (not `brain/factory.json`) counts as no change at merge time: no sync, no new tests (6.2).
8. The classifier model runs again for a synced head (one call under its cap). Reusing its answer when the patch is byte-identical is left for later (10).
9. Limits: 3 syncs per task (`sync.maxPerTask`), 1 new plan after a wait (`turns.maxReplans`). Past the first the task waits at `human_review` as today; past the second it blocks.
10. One draft decision record to accept or edit: `brain/decisions/0026-file-turns.md` (section 17).
11. No new dependency of any kind. The Dockerfile does not change.

---

## 1. Scope

### In
- **File claims**: one row per task in a new `file_claims` table, made from the plan's `affectedFiles` after normalization, with the product's shared files left out.
- **The turn check** in code when an approved plan would start to build: no overlap with a claim ahead, build at once; overlap, the new state `awaiting_turn`, which has no handler, no lease, and no slot.
- **Promotion and release**: a claim is released when its task is `merged` or `cancelled`; the first waiting task whose files are free moves to `building`. Done by the process that merged or cancelled, and repaired by the runner tick.
- **Build start from the current default branch**: a task branch with no commit of its own is moved to the default branch tip; code checks that the plan is still valid, writes a note of what changed in the plan's files, and gives it to the builder. An invalid plan goes back to the analysis once.
- **`apptoria turn`**: the line per product, one task's claim, and `--skip` for the Operator.
- **Merge-time sync** in the `risk` step, replacing "the default branch moved, wait for the Operator": classify the move (unchanged, brain only, no common file, shared files only, common files), merge the default branch into the task branch, combine shared files by rule, install, verify again, and record a risk-gate check for the synced head. Common files or a conflict go to the builder as an integration round, and the reviewers see only what changed since the reviewed head.
- **Shared-file rules**: `package_json` (combined by keys), `lockfile` (regenerated by the product's package manager), `append_lines` (index files, both sides only added lines). The list is in `brain/factory.json` with defaults by stack profile.
- **A product merge lock** around the last check and the merge, and a tripwire that tells a factory merge from a builder that moved the default branch.
- **CLI**: `apptoria turn`, a `Waiting for a turn` block in `status`, turn and sync lines in `status T-NNNN`, `review`, `approve`, `doctor`, and `config`.

### Out, with stand-ins
| Deferred | To | Stand-in in M7 |
|---|---|---|
| Rebasing a task branch | Not planned | A merge of the default branch into the task branch; history keeps what was reviewed |
| Globs in `affectedFiles` or in the shared list | Later | Exact paths; a folder when the plan names one |
| Overlap by content (two tasks editing the same function through different files) | Not planned | The tests after a sync; the reviewers of an integration round |
| Combining `package.json` beyond added keys (version bumps, removed keys, other fields) | Later | Back to the builder with the reason |
| Merging a lockfile | Never (Operator's decision) | Regenerated from the combined `package.json` |
| Shared-file rules for other stacks (Cargo, Poetry, Go) | With those stack profiles | The product's own list in `brain/factory.json` with `append_lines` where it fits; else the builder |
| Reusing the classifier's answer for a synced head with an identical patch | Later | The classifier runs again under its cap |
| A parked task giving up its files after a time | Open point 2 | `apptoria turn T-NNNN --skip`, the status block, the 24 hour notice |
| Priorities in the line (an urgent task jumping ahead) | Later | First come first served; the Operator skips a turn |
| Turns across products, or across factories that share a product repo | Not planned | One product, one factory data folder |
| Verifying the merge result on the default branch after the merge | Phase 2 (a merge queue) | The synced head is verified and is exactly the tree that lands, under the merge lock |
| Syncing a task that waits at `human_review` before the Operator looks at it | Later | The sync runs when the Operator approves (6.8) |
| Posting the sync as a pull request update | Phase 2 | Local branch and run folder records |

Kept rules: US English, no em dashes, the person is "Operator"; source labels, brain paths, and provider, model, and machine names never in client output; nothing pushed outside `apptoria publish`; everything inside the factory folder except commits, hooks, and worktree entries in a product repo (decision 0015); one PR; Linux and Windows CI green; the Docker image builds and runs `status`.

---

## 2. Package and file layout

```
packages/core/src/
  turns.ts                 NEW      ClaimEntrySchema, FileClaimSchema, TurnStartSchema, normalizePlanPath, planClaimEntries,
                                    entriesOverlap, claimBlockers, planValidity, renderTurnNote, renderReplanFeedback,
                                    TURN_DEFAULTS (pure)
  shared-files.ts          NEW      SharedFileRuleSchema, SHARED_FILE_DEFAULTS, resolveSharedFiles, combinePackageJson,
                                    onlyAddedLines, lockfileCommands (pure)
  sync.ts                  NEW      SyncRecordSchema, classifySync, isBrainOnly, reviewDelta, SYNC_DEFAULTS,
                                    builderMovedDefaultBranch (pure)
  task.ts                  CHANGED  TASK_STATES gains "awaiting_turn"
  spec.ts                  UNCHANGED (affectedFiles stays an array of strings; rules live in turns.ts)
  project.ts               CHANGED  stack?, files?: {...} in brain/factory.json
  config.ts                CHANGED  turns?: {...}, sync?: {...}
  env.ts                   CHANGED  turnsOff (APPTORIA_TURNS), syncOff (APPTORIA_SYNC)
  audit.ts                 CHANGED  RunState adds syncCount, replanCount, pendingApproval; event type "turn"
  verdict.ts               CHANGED  decidedBy gains "factory"
  decision.ts              CHANGED  MergeDecision gains carriedFromHeadSha
  review-bundle.ts         CHANGED  ReviewBundle gains scope
  risk-gate.ts             CHANGED  RiskGateCheck gains sync; decideGate and its texts unchanged
  failure-record.ts        CHANGED  kind "sync_integrate", one classification rule
  ports.ts                 CHANGED  FileClaimStore; ProjectHost.compare, mergeDefaultInto, resolveMergePaths, concludeMerge,
                                    mergeState, unionMerge, defaultBranchMoves; ProjectLocks name "merge"
packages/machines/src/
  supervisor/prompt.ts     CHANGED  the affectedFiles instruction; PLAN_PROMPT_VERSION changes
  supervisor/validate.ts   CHANGED  validatePlan rejects paths that normalizePlanPath refuses
  builder/prompt.ts        CHANGED  changed_since_plan block; SyncFixItem and the sync unit role lines
  reviewers/prompt.ts      CHANGED  the paragraph for a round with a scope (file name to be confirmed)
packages/orchestrator/src/
  turns/enter.ts           NEW      enterBuild: the turn check
  turns/promote.ts         NEW      releaseClaim, promoteWaiting, skipTurn
  turns/start.ts           NEW      prepareBuildStart: refresh the branch, validity, the note
  turns/tick.ts            NEW      TurnKeeper.tick: repair and the stale notice (runs in the runner)
  sync/sync.ts             NEW      syncBeforeGate: classify, merge, combine, install, open the sync round
  sync/combine.ts          NEW      combineSharedFiles: applies the rules through the host and the command runner
  sync/carry.ts            NEW      carryApproval, syncRoundOf, mergeUnderLock
  handlers/plan.ts         CHANGED  resumeAfterPlan calls enterBuild; the cancel path releases the claim
  handlers/building.ts     CHANGED  prepareBuildStart; the sync fix item; the merge left in progress; tripwire v2
  handlers/verifying.ts    CHANGED  the commit check of a sync round (merge concluded, no markers, default tip contained)
  handlers/reviewing.ts    CHANGED  the scoped bundle for the round after an integration
  handlers/risk.ts         CHANGED  syncBeforeGate first; brain-only counts as up to date; the carried approval
  handlers/automerge.ts    CHANGED  a moved default branch goes back to risk; the merge lock around check and merge
  handlers/decision.ts     CHANGED  approveNow starts a sync instead of merging an out-of-date head; the merge lock
  handlers/closing.ts      CHANGED  handleMerged releases the claim and promotes
  handlers/merge.ts        CHANGED  only applyProjectEntries: the merge lock around the brain merge. mergeAndClose unchanged
  handlers/paths.ts        CHANGED  claim, turn, and sync paths
  preview/advance.ts       CHANGED  a green sync round: carried approval or the scoped review; claim growth after a green unit
  transitions.ts           CHANGED  nine edges (4.2)
  orchestrator.ts          CHANGED  skipTurn; cancel releases the claim and promotes
  runner/loop.ts           CHANGED  turns.tick() in the tick
  context.ts               CHANGED  OrchestratorDeps.claims
packages/adapters/src/
  sqlite/schema.ts         CHANGED  migration 7
  sqlite/sqlite-file-claim-store.ts   NEW
  git/local-git-project-host.ts       CHANGED  the seven host methods
  fs/project-locks.ts      CHANGED  the name "merge"
packages/cli/src/
  turn-command.ts          NEW
  status.ts run.ts review-command.ts hints.ts doctor.ts compose.ts runner-command.ts main.ts   CHANGED
brain/templates/web/files/brain/factory.json   CHANGED  "stack": "web"
brain/stacks/web.md        CHANGED  the shared files of the profile
brain/decisions/0026-file-turns.md   NEW   draft
examples/fake-run/turns/{script-*.json,app/}   NEW
.env.example               CHANGED  APPTORIA_TURNS, APPTORIA_SYNC
docs/design/milestone-7.md NEW      this file
```

Run folder additions:

```
runs/T-0043/
  01-spec/claim.json               ClaimFileSchema: the entries made from the plan, what was dropped and why (internal)
  01-spec/turn.json                TurnStartSchema: the build start (waited or not, old and new base, validity, note) (internal)
  01-spec/turn-note.md             what changed in the plan's files since the plan, for the builder (internal)
  06-risk/sync/round-<R>/sync.json     SyncRecordSchema, rewritten at each step of the sync (internal)
  06-risk/sync/round-<R>/combine.json  per shared file: rule, result, added keys or the refusal (internal)
  06-risk/sync/round-<R>/install.log   output of the install after the sync (internal)
  06-risk/risk-gates.jsonl         every risk-gate check, appended; risk-gate.json stays the latest (internal)
  02-build/R<R>-a1/build-report.json   written by code for a sync round with no builder run (6.4)
  05-approve/verdict-<R>.json      the sync round, decidedBy "factory"
  05-approve/verdict-<R+1>.json    the carried approval, decidedBy "rule" (6.5), or the approver's verdict (6.7)
```

`<R>` is the verdict round the sync opens. Nothing is written outside the run folder, the database, the task worktree, and the product repo's `.git` (a merge commit on the task branch).

Who writes what: every file above is written under the task lock by the task's own run (the worker, or the CLI in the foreground). The `file_claims` rows are written by any process inside one database transaction per change. The process that promotes a waiting task takes that task's lock for the move, so `events.jsonl` keeps one writer at a time.

---

## 3. Schemas and migration

### 3.1 Migration 7 (`adapters/src/sqlite/schema.ts`)

Additive: one table. The row is the truth for who holds which files and for the order of the line; `01-spec/claim.json` is the audit copy of what the plan gave.

```sql
CREATE TABLE file_claims (
  tenant_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  seq INTEGER NOT NULL,              -- place in line: MAX(seq) + 1 of the tenant, set once, never reused
  status TEXT NOT NULL,              -- waiting | holding | released
  entries TEXT NOT NULL,             -- JSON array of ClaimEntry (3.2)
  plan_version INTEGER NOT NULL,
  queued_at TEXT NOT NULL,           -- the first turn check
  turn_at TEXT,                      -- when it became holding
  released_at TEXT,
  release_reason TEXT,               -- merged | cancelled
  skipped_by TEXT,
  skipped_at TEXT,
  stale_notified_at TEXT,
  PRIMARY KEY (tenant_id, task_id)
);
CREATE INDEX file_claims_open ON file_claims (tenant_id, project_id, status, seq);
```

No task is touched. Tasks that are past their plan when the migration runs have no row: they hold nothing and nobody waits for them, and the merge-time sync covers them. The newer-schema guard of milestone 3 makes an older build refuse the migrated database, which also keeps an older build from reading the state `awaiting_turn`.

### 3.2 Claims (`core/src/turns.ts`)

```ts
export const CLAIM_STATUSES = ["waiting", "holding", "released"] as const;

export const ClaimEntrySchema = z.strictObject({
  /** As the plan wrote it, after normalization (5.1), for display. */
  path: z.string().min(1).max(400),
  /** The comparison key: `path` in NFC, lower case. */
  key: z.string().min(1).max(400),
  kind: z.enum(["file", "folder"]),
  /** `plan`: from affectedFiles. `built`: a file the task changed that the plan did not list. */
  source: z.enum(["plan", "built"]),
});
export type ClaimEntry = z.infer<typeof ClaimEntrySchema>;

export const FileClaimSchema = z.strictObject({
  tenantId: z.string(), taskId: z.string(), projectId: z.string(),
  seq: z.number().int().min(1),
  status: z.enum(CLAIM_STATUSES),
  entries: z.array(ClaimEntrySchema).max(400),
  planVersion: z.number().int().min(1),
  queuedAt: z.iso.datetime(),
  turnAt: z.iso.datetime().optional(),
  releasedAt: z.iso.datetime().optional(),
  releaseReason: z.enum(["merged", "cancelled"]).optional(),
  skippedBy: z.string().optional(),
  skippedAt: z.iso.datetime().optional(),
  staleNotifiedAt: z.iso.datetime().optional(),
});

/** `01-spec/claim.json`. */
export const ClaimFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  planVersion: z.number().int().min(1),
  entries: z.array(ClaimEntrySchema),
  /** Plan paths that hold nothing, each with its reason. */
  dropped: z.array(z.strictObject({
    path: z.string(),
    reason: z.enum(["shared_file", "brain", "invalid", "duplicate", "over_limit", "repo_root"]),
  })),
  sharedFiles: z.array(z.string()),          // the product's list used for this check
  createdAt: z.iso.datetime(),
});

/** One task ahead that makes a task wait, with the entries they have in common. */
export type ClaimBlocker = { taskId: string; seq: number; status: "waiting" | "holding"; paths: string[] };
```

### 3.3 Build start record (`core/src/turns.ts`), `01-spec/turn.json`

```ts
export const TurnStartSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  planVersion: z.number().int().min(1),
  waited: z.boolean(),
  /** Tasks it waited behind, when it waited. */
  behind: z.array(z.string()),
  skippedBy: z.string().optional(),
  /** The commit the plan was written against, and the default branch tip the build starts from. */
  planBaseSha: z.string(),
  startBaseSha: z.string(),
  refreshed: z.boolean(),                    // the branch was moved to startBaseSha
  /** Tasks whose merges lie between the two commits, from the merge subjects. */
  mergedTasks: z.array(z.string()),
  /** Plan entries changed between the two commits. */
  changed: z.array(z.strictObject({
    path: z.string(),
    status: z.enum(["added", "modified", "deleted", "renamed"]),
    additions: z.number().int().min(0), deletions: z.number().int().min(0),
  })),
  /** Empty when the plan still holds. Each line is a sentence for the analysis (5.6). */
  invalid: z.array(z.string()),
  note: z.strictObject({ written: z.boolean(), chars: z.number().int().min(0), truncated: z.boolean() }),
  startedAt: z.iso.datetime(),
});
```

### 3.4 Sync record (`core/src/sync.ts`), `06-risk/sync/round-<R>/sync.json`

```ts
export const SYNC_KINDS = ["clean", "shared", "integrate"] as const;
export const SYNC_STATUSES = ["started", "merged", "conflicted", "verified", "integrated", "abandoned"] as const;
export const SYNC_INTEGRATE_REASONS = ["common_files", "merge_conflict", "combine_refused", "regenerate_failed",
  "install_failed", "tests_failed"] as const;

export const SyncRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  /** The verdict round the sync opened (`verdict-<round>.json`, fix unit `R<round>`). */
  round: z.number().int().min(2),
  /** The n-th sync of the task. */
  n: z.number().int().min(1),
  trigger: z.enum(["risk", "automerge", "approve"]),
  kind: z.enum(SYNC_KINDS),
  status: z.enum(SYNC_STATUSES),
  reviewedHeadSha: z.string(),               // R: what the reviewers and the approver saw
  reviewedRound: z.number().int().min(1),
  oldBaseSha: z.string(),                    // merge base of R and the default branch
  defaultBranch: z.string(),
  defaultSha: z.string(),                    // M: the default branch tip that was merged in
  syncedHeadSha: z.string().optional(),      // H: the merge commit made by code; absent while a merge is in progress
  mine: z.array(z.string()),                 // files of the change (oldBase..R)
  theirs: z.array(z.string()),               // files changed in the default branch (oldBase..M)
  common: z.array(z.string()),
  shared: z.array(z.strictObject({
    path: z.string(),
    rule: z.enum(["package_json", "lockfile", "append_lines"]),
    result: z.enum(["combined", "regenerated", "refused"]),
    detail: z.string().max(500).optional(),  // "added dependencies: zod, date-fns" or the refusal
  })),
  conflicts: z.array(z.string()),            // unmerged paths when the merge stopped
  integrateReason: z.enum(SYNC_INTEGRATE_REASONS).optional(),
  install: z.strictObject({
    command: z.string(), exitCode: z.number().int().nullable(), durationMs: z.number().int().min(0),
  }).optional(),
  /** True once a builder run worked on this round. */
  builder: z.boolean(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
});
```

### 3.5 Run state, verdict, bundle, decision, gate, failure records
- `RunStateSchema` gains `syncCount?: z.number().int().min(0)` (syncs made for this task), `replanCount?: z.number().int().min(0)` (new plans after an invalid plan at build start), and
  ```ts
  pendingApproval: z.strictObject({
    decidedBy: z.string().min(1),
    decidedAt: z.iso.datetime(),
    comments: z.string().optional(),
    reviewedHeadSha: z.string(),
    /** The risk the Operator approved; null when they decided before a classification. */
    risk: RiskLevelSchema.nullable(),
  }).optional()
  ```
- `RunEventSchema` gains the type `"turn"` (data: `status`, `behind`, `paths`, `skippedBy`) so the line can be rebuilt from `events.jsonl`. Sync steps are `notice` events with `step: "risk"` and `data.sync`.
- `VerdictSchema.decidedBy` gains `"factory"`: the round a sync opens. Its `changes` hold one item with no `findingId`.
- `ReviewBundleSchema` gains
  ```ts
  scope: z.strictObject({
    kind: z.literal("since_reviewed"),
    reviewedHeadSha: z.string(), reviewedRound: z.number().int().min(1),
    defaultSha: z.string(),
    /** Files of the change that the reviewers are not asked to read again. */
    unchangedFiles: z.number().int().min(0),
  }).optional()
  ```
- `MergeDecisionSchema` gains `carriedFromHeadSha: z.string().optional()`: the head the Operator approved, when the merged head is its sync (6.8).
- `RiskGateCheckSchema` gains `sync: z.strictObject({ n, round, kind, defaultSha, reviewedHeadSha }).optional()`. `GATE_BLOCKERS`, `decideGate`, `gateAllowsMerge`, `gateClearsHead`, and the texts do not change. `base_moved` now means "the default branch moved and the change was not synced" (sync off, the limit reached, or the head changed).
- `recordGate` also appends the check to `06-risk/risk-gates.jsonl`, so the check of the reviewed head is kept when the check of the synced head replaces `risk-gate.json`.
- `FAILURE_KINDS` gains `"sync_integrate"` with `code` holding a `SYNC_INTEGRATE_REASONS` value. `classifyFailureRecord` gets one rule before N1 (the next free `N` id, to be confirmed against `failure-record.ts`): kind `sync_integrate` is class `none`. It is counted by `apptoria failures`, never sent to the brain writer: an overlap is not a mistake of an agent. A failed test after a sync is recorded as `verify_failed` by the existing code.

### 3.6 Config, environment, product config
- `FactoryConfigSchema` gains
  - `turns?: strictObject({ enabled?, maxEntries?, noteMaxChars?, noteMaxFileChars?, maxReplans?, staleNoticeHours? })`
  - `sync?: strictObject({ enabled?, maxPerTask?, lockWaitMs?, installTimeoutMs? })`
- `TURN_DEFAULTS = { enabled: true, maxEntries: 200, noteMaxChars: 12_000, noteMaxFileChars: 3_000, maxReplans: 1, staleNoticeHours: 24 }`.
- `SYNC_DEFAULTS = { enabled: true, maxPerTask: 3, lockWaitMs: 60_000, installTimeoutMs: 600_000 }`.
- `RuntimeEnv.turnsOff`: true when `APPTORIA_TURNS` is `0`, `off`, or `false`: no turn check in that session, every plan builds at once, existing rows are still released. `RuntimeEnv.syncOff`: the same for `APPTORIA_SYNC`: a moved default branch waits for the Operator as before milestone 7.
- `ProjectVerifyConfigSchema` gains
  ```ts
  /** The stack profile of the product (`apptoria new --stack`). Picks the default shared files. */
  stack: z.string().regex(STACK_ID_PATTERN).optional(),
  files: z.strictObject({
    /** Added to the profile's defaults; an entry for a default path replaces its rule. */
    shared: z.array(z.strictObject({
      path: z.string().min(1).max(200),               // exact path from the repository root
      rule: z.enum(["package_json", "lockfile", "append_lines"]),
    })).max(20).optional(),
    /** `false` drops the profile's defaults, so only `shared` applies. */
    sharedDefaults: z.boolean().optional(),
    /** `false`: tasks of this product never wait for a turn. */
    turns: z.boolean().optional(),
    /** `false`: a moved default branch waits for the Operator, as before milestone 7. */
    sync: z.boolean().optional(),
    /** Replaces the command that regenerates the lockfile (7.3). */
    regenerate: z.string().min(1).optional(),
  }).optional()
  ```
  Read at the default branch tip when it is used (the turn check, the sync). No agent can write the file (guard rule B3), so the tip is as safe as the base commit and is what the Operator last committed.
- `SHARED_FILE_DEFAULTS` (`core/src/shared-files.ts`):
  ```ts
  export const SHARED_FILE_DEFAULTS: Readonly<Record<string, readonly SharedFileRule[]>> = {
    web: [
      { path: "package.json", rule: "package_json" },
      { path: "pnpm-lock.yaml", rule: "lockfile" },
      { path: "package-lock.json", rule: "lockfile" },
      { path: "yarn.lock", rule: "lockfile" },
    ],
  };
  ```
  `resolveSharedFiles(config)` (pure): the defaults of `config.stack`, or of `web` when the key is missing or names a profile without defaults (decision 0004: the default stack is web), unless `sharedDefaults` is false; then the product's entries, by normalized path. A `package.json` in a subfolder is shared only when the product lists it.
- `factory.config.ts` does not change. No machine is added.

---

## 4. State machine changes

### 4.1 A waiting state, not a marker

Two ways to keep a task out of the runner: a new state with no handler, or a marker on a task that stays in `building` (the existing `not_before` column, or a flag).

This design adds the state `awaiting_turn`. Reasons:
- **No slot by construction.** `RUNNABLE_STATES` is derived from the handlers. A state with no handler is never claimed, never leased, and never counted, with no new condition in `claimNext`. A marker needs a new clause in the claim query, and every foreground run (`drive` ignores `not_before`) needs a second guard.
- **A foreground run parks on its own.** `drive` returns the record when the state has no handler.
- **It is visible everywhere without special cases.** `apptoria status` groups by state, `events.jsonl` and `task_events` record the wait as two transitions with times, and `apptoria cost` shows no spend between them.
- **A marker would lie.** A task shown as `building` that does not build would need an exception in `status`, in the hints, in the stale-run checks, and in every later reader of the state.
- **`not_before` is taken.** The daily cap and the crash retry set and clear it; `apptoria resume` clears it. A turn that a retry timer can end is not a turn.

Cost of the state: one entry in `TASK_STATES`, the exhaustive maps the compiler points at, the lifecycle diagram, and a process that moves the task out, because a state with no handler cannot move itself (5.5).

`awaiting_turn` is not added to `WAITING_STATES`: those wait on a human, get the "waiting for you" notice in `handleExit`, and are listed in the `Waiting for you` block. A task that waits for its turn waits on another task. The turn check sends its own notice (9.3).

### 4.2 Edges (`transitions.ts`)

| Edge | Why |
|---|---|
| `plan_ready -> awaiting_turn` | An automatically approved plan overlaps a claim ahead |
| `plan_review -> awaiting_turn` | The same, after the Operator approved the plan |
| `awaiting_turn -> building` | The turn came, or the Operator skipped it |
| `building -> analyzing` | At build start, code found the plan no longer valid (5.6) |
| `risk -> verifying` | A sync that needs no builder: the synced head is verified again (6.4) |
| `risk -> building` | A sync that needs the builder: common files or a conflict (6.6) |
| `verifying -> risk` | A verified sync with no builder run: the approval is carried, no review (6.5) |
| `automerge -> risk` | The default branch moved between the gate and the merge (6.1) |
| `human_review -> risk` | The Operator approved a change whose default branch moved (6.8) |

`awaiting_turn -> cancelled` and `awaiting_turn -> blocked` come from the generic rules of `buildTable`. No handler is added.

### 4.3 `unblock`, cancel, runnable states
- `unblock`: nothing blocks from `awaiting_turn`. A task blocked while it builds or verifies a sync round resumes through the existing branches (`building`, `verifying`); its sync record is found by the round (6.4), and the first step of each handler repairs a merge that was lost.
- `cancel` of any task with a claim releases it and promotes (5.5). The cancel of a waiting task needs no stop request: nothing runs it.
- `RUNNABLE_STATES` does not change: `awaiting_turn` has no handler.

---

## 5. The turn rules

### 5.1 Path normalization (`normalizePlanPath`, pure)

Input: one string of `affectedFiles`. Output: `{ path, key, kind }` or a refusal.

1. Trim. Replace every `\` with `/`. Drop a leading `./` (repeated). Collapse `//` to `/`.
2. A trailing `/`, `/*`, or `/**` marks a folder and is removed. Any other `*`, `?`, `[`, or `{` is refused (`invalid`): no globs.
3. Refuse (`invalid`): an empty result, a leading `/`, a drive letter (`^[A-Za-z]:`), a `..` segment, a `.git` segment, a control character, or more than 400 characters.
4. Refuse (`repo_root`): `.` or an empty path after step 2. A plan cannot claim the whole repository.
5. Drop (`brain`): a path whose first segment is `brain`. No builder can write there, and brain changes are not tasks (6.12).
6. `path` is the result, with the letter case the plan used. `key` is `path.normalize("NFC").toLowerCase()`.
7. `kind` is `folder` when step 2 marked it, or when the repository has tracked files under `path + "/"` (the plan named an existing folder without the slash). The caller passes the tracked files of the worktree (`host.listFiles`), compared by key. Otherwise `file`.

Comparison uses `key` on every platform. On the Operator's Windows PC `src/Cart.ts` and `src/cart.ts` are one file; on Linux they are two. A wrong "same" costs a wait; a wrong "different" costs an integration round. The first is cheaper and the result is the same on both systems (open point 5).

`planClaimEntries({ affectedFiles, shared, trackedFiles, maxEntries })` (pure) applies the steps in order, then drops entries whose key is a shared file of the product (`shared_file`), duplicates by key (`duplicate`), and everything past `maxEntries` (`over_limit`, 200), and returns `{ entries, dropped }`. A file entry that lies under a folder entry of the same plan is kept; it changes nothing.

`validatePlan` rejects a plan whose `affectedFiles` hold an `invalid` or `repo_root` path, with the path in the message, so the Supervisor's one retry fixes it. The plan instruction changes to:

> List affectedFiles: every file you expect to create or change, as a path from the repository root with forward slashes. Name a folder (ending in /) only when this task creates several new files in it that you cannot name yet. Other tasks of this product wait for the files you list, so do not list files you only read, and do not list a parent folder to be safe.

A plan with an empty list holds nothing and never waits; the merge-time sync is its safety net.

### 5.2 Overlap (`entriesOverlap`, `claimBlockers`, pure)

Two entries overlap when:
- both are files and their keys are equal;
- one is a folder `F` and the other's key equals `F` or starts with `F + "/"` (a file in it, or a folder in it or around it).

Nothing else overlaps: two files in the same folder do not, and a file does not overlap a folder that the other plan did not name.

`claimBlockers(candidate, ahead)` returns, for every claim in `ahead` (lower `seq`, status `waiting` or `holding`, same product) that overlaps the candidate, a `ClaimBlocker` with the common paths, in `seq` order. A task waits exactly when this list is not empty.

Waiting claims ahead count too. With T1 holding `a.ts`, T2 waiting for `a.ts` and `b.ts`, and T3 wanting `b.ts`: T3 waits behind T2, although `b.ts` is free now. That is first come first served: a later task never overtakes an earlier one on a file both want. The price is that T3 could have run; the gain is that T2 cannot be starved by a stream of later tasks.

As built (WP1): the `paths` of a blocker are the candidate's entries that overlap the claim ahead, in the candidate's spelling, so a notice names the files the waiting task wants.

### 5.3 What "active" means: who holds files

A task holds its files from the moment it passes the turn check until it is `merged` or `cancelled`. In terms of states:

| State of the other task | Holds files | Why |
|---|---|---|
| `queued`, `analyzing`, `awaiting_answers` | No | It has no plan |
| `plan_ready`, `plan_review` (first plan) | No | The plan is not approved and may change; holding would let a task that never starts stop others |
| `awaiting_turn` | Its place in line | 5.2 |
| `building`, `verifying`, `previewing`, `reviewing`, `approving`, `risk`, `automerge` | Yes | Its branch changes or holds those files |
| `human_review` | Yes | The change is finished and not merged. Letting a later task take the files guarantees an integration round for one of the two |
| `blocked` after its build started | Yes | The same; its branch holds half of the change |
| `analyzing`, `plan_ready`, `plan_review` after its build started (preview feedback, a new plan) | Yes | It has commits on those files |
| `merged`, `learning`, `done` | No | Its change is on the default branch |
| `cancelled` | No | Its branch is dropped |

Starvation trade-off (open point 2). A task that waits for the Operator at `human_review`, or is blocked, holds its files for as long as the Operator leaves it there, and every task behind it on those files waits. The alternative, letting parked tasks give up their files after a time, turns a wait into a certain collision that costs a builder run and a review round, and makes the result depend on a timer. This design keeps the hold and makes it visible and cheap to end:
- `apptoria status` lists the waiting task with the state of the task ahead, and marks a task in `Waiting for you` that others wait for (9.2).
- After `turns.staleNoticeHours` (24) the runner sends one notice per waiting task and day: who is ahead, that it waits for the Operator, and the two commands that end the wait (decide on the task ahead, or `apptoria turn T-NNNN --skip`).
- `apptoria turn T-NNNN --skip` starts the waiting task at once.

A task that never started (a plan the Operator has not approved yet) holds nothing, so an unanswered plan review never stops another task.

### 5.4 The turn check (`enterBuild`, `turns/enter.ts`)

`resumeAfterPlan` calls `enterBuild(ctx, from, state, note)` where it moved to `building` (both branches; the branch that goes to `reviewing` because every increment is built only updates the claim, step 7). It runs under the task lock, in the worker or in the terminal that approved the plan. Re-entrant.

1. Switches: when `turns.enabled` is false, `env.turnsOff` is set, the product's `files.turns` is false, or the factory was composed without a `FileClaimStore`, write the run state and move `from -> building` exactly as today. No row.
2. Read the spec, the product's `brain/factory.json` at the default branch tip (`resolveSharedFiles`; an unreadable file gives the profile defaults and one notice event), and the tracked files of the task worktree.
3. `planClaimEntries(...)`. Write `01-spec/claim.json`. One notice event when entries were dropped for a reason other than `shared_file`.
4. `claims.enter({ ref, projectId, planVersion, entries })`: one transaction (`BEGIN IMMEDIATE`). No row: insert it with the next `seq`, compute `claimBlockers` against the open rows ahead, and set `holding` (with `turn_at`) when there is none, else `waiting`. A row exists (a rerun after a crash, a second plan): keep its `seq`; a `holding` row stays `holding` and gets the union of its `built` entries and the new plan entries; a `waiting` row gets the new entries and its blockers are computed again. Returns the row and the blockers.
5. `holding`: write the run state as `resumeAfterPlan` did (the cursor), append a `turn` event (`status: "holding"`, the number of open claims compared), and move `from -> building` with the existing note.
6. `waiting`: append a `turn` event (`status: "waiting"`, `behind`, `paths`), write the run state with the build cursor already set (so the later move needs no write), move `from -> awaiting_turn` with the note `Waits for its turn behind T-0041: src/cart.ts (+1 more)`, and send the notice of 9.3. The handler returns `continue`; `drive` finds a state with no handler and parks. The worker exits, the lease is released, the slot is free.
7. A task whose build already started (`holding`, and its branch has commits): step 4 only adds entries. When the new entries overlap an open claim of another task, in either direction, append a `turn` event with `status: "overlap"` and send one `warn` notice (9.3). The task goes on (5.8).

Crash safety: the row is written before the move. A rerun finds the row and repeats step 5 or 6 from it. A row that says `holding` while the task still sits in `plan_ready` is finished by the rerun; a row that says `waiting` with the task in `plan_ready` is recomputed, so a claim ahead that was released in between is not waited for.

As built (WP3):
- "Build already started" (step 7) means `feedbackResume` is set or the worktree head differs from `workspace.baseSha`. Such a task never waits: when its row comes back `waiting` (it had no row, for example turns were switched on in between), it still moves to `building`, and the next promotion makes the row `holding`.
- The overlap warning of step 7 covers only entries that are new to the row, so a rerun does not warn twice.
- The notices write `<prefix>` as `apptoria`, like the other notices of the orchestrator (`PREFIX` in `handlers/closing.ts`).

### 5.5 Release and promotion (`turns/promote.ts`)

`releaseClaim(d, ref, reason)`: sets the row `released` with the reason (`merged`, `cancelled`); nothing when there is no row or it is released.

`promoteWaiting(d, projectRef)`:
1. `claims.promote(projectRef)`: one transaction. Walk the `waiting` rows of the product in `seq` order; a row with no blocker among the open rows ahead becomes `holding` with `turn_at`. A promoted row counts as ahead for the rows after it in the same walk. Returns the promoted rows.
2. For each promoted row: take that task's lock without waiting. When the task is in `awaiting_turn`, move it `awaiting_turn -> building` with the note `Its turn came: T-0041 merged` (or `was cancelled`), append the `turn` event, and send the notice of 9.3. When the lock is busy or the move fails, leave it: the row already says `holding` and the runner tick finishes the move.

Callers:
- `handleMerged` (the first handler after any merge, automatic or by the Operator): `releaseClaim(..., "merged")`, `promoteWaiting`, then the existing move to `learning`. Release and promotion are inside one `try`: a failure is one notice event and never keeps a merged task from its learning step.
- `orchestrator.cancel` and the `cancelled` branch of `applyDecision`: `releaseClaim(..., "cancelled")`, `promoteWaiting`.
- `TurnKeeper.tick()` (below).

The promoted task keeps its `dispatch`. With `runner`, the next runner tick claims it like any `building` task. With `manual` (created with `--foreground`, no runner), the notice names the command that continues it.

`TurnKeeper.tick()` (`turns/tick.ts`), called from the runner tick after housekeeping, with the same error handling as the preview tick. Each pass, cheap database reads only:
1. An open row whose task is `merged`, `learning`, `done`, or `cancelled`: release it (a crash between the merge and the release).
2. `promoteWaiting` for every product that has a `waiting` row.
3. A task in `awaiting_turn` whose row is `holding`: finish the move (step 2 above). A task in `awaiting_turn` with no row or a released row (turns were switched off, or the row was lost): move it to `building` with the note `Turns are off; building`.
4. A `waiting` row older than `staleNoticeHours` whose first blocker waits on the Operator (`human_review`, `plan_review`, `awaiting_answers`, `blocked`), with no `stale_notified_at` in the last 24 hours: the stale notice of 9.3, then set the column.

Without a runner the direct callers do all of it; the tick only repairs.

As built (WP3): `Orchestrator.cancel` returns `{ started }`, the tasks whose turn came, for the cancel line of 9.2 (WP6). The cancel branch of `applyDecision` releases and promotes too. The tick's step 1 releases with reason `cancelled` for a cancelled or unknown task and `merged` otherwise. The stale notice says `Decide: apptoria review T-0041` when the task ahead is at `human_review`, and `apptoria status T-0041` for the other states that wait on the Operator. `Orchestrator.tickTurns(tenantId)` runs one pass; the runner wires it as `LoopDeps.turns`.

### 5.6 Build start: the current default branch, the validity check, the note (`prepareBuildStart`, `turns/start.ts`)

`handleBuilding` calls it for an increment unit after `ensureWorkspace` and the stale-lock cleanup, before the verification commands are discovered. It applies to every task, whether it waited or not. Re-entrant: it returns at once when `01-spec/turn.json` exists for the current `planVersion` and `startBaseSha`, or when the task branch already has commits of its own.

1. Facts: `ws.baseSha` (the commit the plan was written against, `planBaseSha`), the default branch tip `M`, the worktree head. When the head differs from `ws.baseSha` (the task has commits: a later increment, or a build that resumes after preview feedback), write nothing and return `{ ok: true }`.
2. `M` equals `planBaseSha`: write `turn.json` with `refreshed: false`, no changes, no note. Return.
3. Refresh: `host.mergeDefaultInto(ws, { targetSha: M })`. The branch has no commit of its own, so this is a fast-forward and cannot conflict. Write `workspace.baseSha = M` to `run.json`. A crash between the two is repaired by the rerun: the head then equals `M`, which is the default tip, and step 1 treats "head equals the default tip and differs from the recorded base" as "refreshed, record it".
4. Compare: `host.compare(project, { from: planBaseSha, to: M, paths: <the plan entries>, patch: true })` gives the changed files under the plan's entries with their status and the patch. `host.commitsSince(ws, planBaseSha)` gives the merge subjects, from which the task ids are read (`Merge T-0041: ...`).
5. Validity, `planValidity({ entries, changes, trackedAfter })` (pure). The plan is no longer valid when:
   - **V1** a file entry was deleted or renamed away between the two commits (the plan meant to change a file that is gone): `src/cart.ts was deleted or renamed by T-0041`;
   - **V2** a file entry was added between the two commits (the plan meant to create a file that another task created): `src/coupon.ts was created by T-0041`;
   - **V3** a folder entry that had tracked files at `planBaseSha` has none at `M`.
   
   A modified file is not a reason: the builder gets the note. Nothing else is checked; in particular code does not judge whether the plan still makes sense.
6. Invalid: write `turn.json` with `invalid`. When `replanCount` is below `turns.maxReplans` (1): set `pendingFeedback` to `renderReplanFeedback(...)` (a fixed text: the default branch changed while the task waited, the listed parts of the plan no longer hold, update the plan for the repository as it is now, keep the scope and the acceptance criteria), add one to `replanCount`, move `building -> analyzing` with the note `The plan no longer fits the default branch: <first reason>. Planning again`, send the notice of 9.3, and return `{ ok: false }` so the handler returns `continue`. The analysis and the plan step run as a refinement; the new plan passes the approval rules through the helper milestone 6 added for feedback (`feedbackPlanReasons`: a reason the Operator already approved is not asked again while the scope is unchanged), then `enterBuild`, which finds the row `holding` and only replaces its entries. At or above the limit: `block(ctx, "building", ...)` with the reasons; the Operator resumes with instructions or cancels.
7. Valid with changes: `renderTurnNote(...)` writes `01-spec/turn-note.md`: one line per changed plan file (`- src/cart.ts: modified by T-0041 (Add a coupon field), +12 -3`), then the patch, at most `noteMaxFileChars` (3,000) per file and `noteMaxChars` (12,000) in total, with a line that says to open the file when a part was cut. Write `turn.json`. One notice event.
8. Valid with no change in the plan's files: `turn.json` with `refreshed: true` and no note.

The builder: `builderCall` takes `changedSincePlan?: string` (the text of `turn-note.md`) for every increment unit of the task, and prints it as

```
<changed_since_plan>
The default branch changed after this plan was written. These changes are already in your worktree:
...
Build on the files as they are now. Keep the plan's scope. Do not undo these changes.
</changed_since_plan>
```

The builder prompt version changes. No model is called to write the note.

As built:
- (WP1) V3 is found from the deletions and renames between the two commits under the folder entry, checked against the tracked files at `M`: a folder that had no tracked files at `planBaseSha` is never reported.
- (WP3) Build start runs only while turns are on (the switches of 5.4 step 1); with turns off a task builds as in milestone 6. It refreshes again at a later build start of the same plan version while the branch still has no commit (an attempt after a failed verification), comparing from the `planBaseSha` the first start recorded. A `turn.json` of the current plan version whose `startBaseSha` is the tip returns at once, also when it lists reasons: after a block for a second invalid plan, a resume with instructions builds instead of blocking again.
- (WP3) The new plan's approval: `planReasons` treats a plan made again after an invalid build start (`replanCount` above 0 and a `turn.json` of an older plan version with reasons) like a plan updated by feedback with no built increment: `spec.v<N>.json` keeps the old spec, the reasons the earlier approval covered are not asked again, and a changed scope adds `feedback_changes_scope`, reused for this case.
- (WP3) The note is passed to the builder for every increment unit of the plan version it was written for, read from `turn-note.md`.

### 5.7 Skipping a turn (`skipTurn`)

`Orchestrator.skipTurn(tenantId, taskId, by)`, called only by `apptoria turn T-NNNN --skip`, under the task lock:
1. The task must be in `awaiting_turn`; otherwise the refusals of 9.1.
2. `claims.skip(ref, by)`: the row becomes `holding` with `skipped_by`, `skipped_at`, and `turn_at`. It keeps its entries, so tasks behind it on the same files now wait for it too.
3. Append a `turn` event (`status: "skipped"`, `skippedBy`, the blockers at that moment), move `awaiting_turn -> building` with the note `Turn skipped by <name>; was behind T-0041 (src/cart.ts)`, and hand the run to the runner or run it in the foreground like `resume`.

The build starts from the current default branch (5.6). The collision with the task that was ahead is handled at merge time: whichever of the two merges second is synced (section 6). No agent, handler, or timer calls `skipTurn`; a test pins that it is referenced only by the CLI command.

### 5.8 Claims when a plan changes
- **Preview feedback (milestone 6)** updates the plan of a task that is already building. `resumeAfterPlan` calls `enterBuild`, which adds the new plan's entries to the `holding` row. The task never goes back to `awaiting_turn`: it has commits, and parking a half-built branch behind another task would need a sync before it could continue. An overlap with another open claim is recorded and announced once (5.4 step 7) and settled at merge time.
- **A waiting task cannot be refined.** `apptoria plan --refine` applies to `plan_review` only, and a waiting task's plan is approved. The Operator can cancel it or skip its turn. Its plan changes in one case, by code: it is found invalid at build start (5.6). It then holds its claim while it is planned again, with its place in line.
- **Files the plan did not list.** After every verified unit, `advance` adds the files the task really changed (`host.changedFiles(ws, baseSha)`, normalized, shared files left out) to the row as `built` entries. This never makes the task wait; it makes the check of later tasks see what the task touches.
- **A plan refined at `plan_review` before the first approval** has no row yet; the check runs once, on the approved version.

### 5.9 The tripwire (`builderMovedDefaultBranch`, pure, `core/src/sync.ts`)

Today any move of the default branch during a builder step blocks the task. With two tasks of one product running, a merge of the other task is such a move.

New rule. After the builder step, when the default branch tip changed from `before` to `after`, `handleBuilding` asks `host.defaultBranchMoves(project, { from: before, to: after })`, which returns `{ forward: boolean, commits: { sha, committerEmail }[] }` (the first-parent commits from `before` to `after`). The tripwire fires when:
- `forward` is false (the branch went backwards or was rewritten), or
- a first-parent commit has the builder's committer email (`BUILDER_GIT_ENV`), or
- a first-parent commit is a commit of this task's own branch.

Otherwise the move was a merge by the factory or a commit by the Operator, and the build goes on with one notice event `The default branch moved during the build (T-0041 merged)`. Every git command of the builder runs with the builder identity in its environment, and the guard refuses `merge`, `push`, `checkout`, `update-ref`, and `branch` with arguments, so a builder that moved the branch would leave its email on the first-parent chain. The block note and the `hook_denied` event stay as they are.

As built (WP3): `defaultBranchMoves` also returns each commit's `subject`, from which the notice reads the merged task ids; without a factory merge the notice reads `The default branch moved during the build`. When the move cannot be read (a git error), the tripwire fires as before.

---

## 6. Merge-time sync

### 6.1 Where it runs

All of it runs in the `risk` step, before the classification, because the risk and the gate must describe the head that will merge (decision 0022). `handleRisk` gets one call at its start, `syncBeforeGate(ctx, { state, verdict, project, ws, trigger })`:
- `handleRisk` is reached from `approving` (the normal path), from `automerge` (the default branch moved between the gate and the merge: `handleAutomerge` now moves `automerge -> risk` with the note `The default branch moved; syncing` instead of handing the task to the Operator), and from `human_review` (the Operator approved, 6.8).
- `syncBeforeGate` returns `none` (go on to the classification), `brain_only` (go on, and pass `upToDate: true` to `decideGate`), `off` (go on; `base_moved` blocks as before), or `started` (it moved the task; the handler returns `continue`).

Preconditions for a sync, else `none` or `off`: the verdict of the round is an approval; the worktree is clean and at `verdict.headSha` (otherwise `head_changed` blocks as today); `mergeReadiness` says not up to date and not already merged; `sync.enabled`, not `env.syncOff`, the product's `files.sync` not false; `syncCount < sync.maxPerTask` (a sync asked for by the Operator's approval is allowed once past the limit).

### 6.2 Classifying the move (`classifySync`, pure)

Inputs: `mine` (the files changed from `B` to `R`, where `B` is the merge base of the reviewed head `R` and the default branch tip `M`; both names of a rename), `theirs` (the files changed from `B` to `M`), and the product's shared files. Paths are compared by the key of 5.1.

| Case | Condition | Result |
|---|---|---|
| (a) | `theirs` is empty | Up to date. Cannot happen after the precondition; kept for completeness |
| (a') | every path of `theirs` is under `brain/` and none is `brain/factory.json` | `brain_only`: no sync |
| (b) | `mine` and `theirs` have no path in common | `clean` |
| (c) | every common path is a shared file | `shared` |
| (d) | any other common path | `integrate` (`common_files`) |

(a') exists for brain changes: after every merge the learning step may commit to `brain/` on the default branch (decision 0023). Such a commit cannot change what the tests or the reviewers saw, so the reviewed head merges as it is. `brain/factory.json` is excluded because it holds the verification commands; a change to it by the Operator is a real change and is synced as case (b). The gate check then records `upToDate` as true with a `notice` event `The default branch moved only in brain/ (2 commits); no sync`.

### 6.3 The sync, step by step (`sync/sync.ts`)

Under the task lock, in the worker. `R` is `verdict.headSha`, `N` is the review round, `next` is `N + 1`.

1. Classify. Write `sync.json` for round `next` with status `started`. A `sync.json` that already exists for round `next` with the same `R` is continued from its status (crash safety, 11).
2. Merge: `host.mergeDefaultInto(ws, { targetSha: M, message: "Sync T-0043 with main at <M, 12 characters>", commit: false })`. The host runs `git merge --no-ff --no-commit` in the task worktree with the factory identity and the hooks off, and answers `{ status: "ready" }` (merged in the index, not committed), `{ status: "conflicts", files }` (stopped with unmerged paths), or `{ status: "up_to_date" }`.
3. Shared files, for kind `shared` and for every shared file among the conflicts of any kind: `combineSharedFiles` (section 7) computes each file from its three versions (`B`, `R`, `M`), writes the result, and stages it. For a `lockfile` the version of `M` is staged first and the regeneration follows in step 5.
4. Decide:
   - Unmerged paths remain that are not shared files, or a combine rule refused, or the kind is `integrate`: the sync needs the builder. Go to 6.6.
   - Otherwise conclude: `host.concludeMerge(ws, { message })` commits the merge with the factory identity and the hooks off. `syncedHeadSha = H`. Status `merged`.
5. Install, when the product has a package manager and `theirs` holds a manifest or a lockfile, or a shared file was combined:
   - a combined `package.json`: the regenerate command of 7.3 (it rewrites the lockfile and installs); the lockfile change is committed by code as a second commit `chore(T-0043): regenerate the lockfile after the sync`, so `H` is that commit;
   - only the default branch changed the manifest or the lockfile: `packageInstallCommand(pm, hasLockfile)`, the frozen install verification would run in a fresh worktree.
   
   The command runs through the `CommandRunner` with the environment and the timeout verification uses (`CI=1`; `sync.installTimeoutMs`). Output goes to `install.log`. A non-zero exit: the sync needs the builder (`regenerate_failed` or `install_failed`), 6.6. After the command the worktree must be clean except for the lockfile; any other modified tracked file sends the sync to the builder (`regenerate_failed`) after `git restore` of those files.
6. Open the round (6.4) and move `risk -> verifying`.

The sync writes only to the task worktree and the task branch. The default branch is not touched until `mergeAndClose`.

### 6.4 The sync round: reusing the fix unit

A sync is modeled as a fix round, the way `rejectNow` models the Operator's change request, so `building`, `verifying`, the attempt loop, the crash rules, and the round numbering work unchanged.

`openSyncRound(ctx, record)` writes, in this order:
1. `05-approve/verdict-<next>.json`: `decision: "changes_requested"`, `decidedBy: "factory"`, `headSha: R`, one change with no `findingId` whose instruction is the fixed text of the kind (below), `reasoning: "The default branch moved after the review; the change was synced with it"`.
2. For a sync with no builder (`clean`, `shared`): `02-build/R<next>-a1/build-report.json` with `status: "completed"`, `headShaBefore: R`, the summary `Synced by the factory: merged <defaultBranch> at <M>` and empty lists. `handleBuilding` treats an existing report as built, and `handleVerifying` takes the unit's start commit from it, so the merge commit satisfies the commit check.
3. `run.json`: `reviewRound: next`, `fixRound: next`, `attempt: 1`, `cycleBase: next` (a fresh approval cycle, like a change request by the Operator), `syncCount + 1`, `workspace.baseSha: M`, without `lastCiFailure`.

`workspace.baseSha` moves to `M` because `M` is now the merge base of the task branch and the default branch. Every later diff (verification discovery, the review bundle, the risk rules) is `M..head`: the change the task adds to the current default branch. The risk rules, the product's critical paths, and the verification scripts are read at `M`.

`syncRoundOf(ctx, round)` (`sync/carry.ts`) reads `sync.json` of a round; a round is a sync round exactly when that file exists. `builderUnit` builds a `SyncFixItem` (`{ source: "sync", kind, instruction, files }`) for a verdict whose `decidedBy` is `factory`.

Verification of the round is the existing `handleVerifying`, with two additions for a sync round:
- the `commit` check also fails when a merge is still in progress (`host.mergeState(ws).inProgress`), when `M` is not an ancestor of the head, or when a file listed in `sync.conflicts` still has a conflict marker at the start of a line (`<<<<<<< `, `>>>>>>> `); each with a sentence the builder can act on;
- nothing else: install (already done in 6.3), lint, types, and tests run as for any unit.

Red after a sync with no builder: the existing loop moves `verifying -> building` with `lastCiFailure`. The builder gets the sync item and the failed check ("Tests always run again after a combine; a failure goes back to the builder with the reason"). `handleBuilding` sets `builder: true` and `integrateReason: "tests_failed"` in `sync.json`, clears `pendingApproval`, and records one `sync_integrate` failure record. From here the round ends like 6.6.

Green: `advance` (the fix branch) asks `syncRoundOf(unit.round)`:
- no sync record: as today (`reviewing`, round `unit.round + 1`);
- a sync record with `builder: false` and the head equal to `syncedHeadSha`: the carried approval (6.5), `verifying -> risk`;
- otherwise: the scoped review (6.7), `verifying -> reviewing`, unless the delta is empty, which also carries.

### 6.5 The carried approval: no new reviews

For a sync that touched no file of the change, or only combined shared files by rule, and whose tests pass, nothing a reviewer judged has changed. `carryApproval(ctx, { record, headSha: H })` writes `05-approve/verdict-<next+1>.json`: `decision: "approve"`, `decidedBy: "rule"`, `headSha: H`, empty `changes`, `waived` and `outOfScope` copied from the approval of round `N`, `reasoning: "Carried from round <N> (head <R>): the default branch was merged in, no reviewed file changed. Verified again at <H>"`. The run state gets `reviewRound: next + 1` without `fixRound`. Status `verified`. The task moves `verifying -> risk`.

`handleRisk` then runs as for any approved head: the rules and the classifier for `H` (the stored risk is for `R`, so it is not reused), the gate from fresh facts, and `recordGate` for `H` with the `sync` field. A success goes to `automerge`; anything else to `human_review`, as today. The check of `R` stays in `risk-gates.jsonl`.

No reviewer and no approver runs. The cost of a `clean` or `shared` sync is the verification time and one classifier call.

### 6.6 Back to the builder: common files or a conflict

Reached from 6.3 step 4 or 5. The record gets `kind: "integrate"`, the reason, `builder: true`, and status `conflicted` (a merge is in progress) or `merged` (git merged the common files without a conflict and code concluded the merge). One `sync_integrate` failure record. `pendingApproval` is cleared with the notice of 9.3.

- **Git merged cleanly but files are common** (`common_files`): code concludes the merge and runs the install of 6.3 step 5 when it applies. The builder's job is to check the combination.
- **A conflict in files that are not shared, or a combine rule refused** (`merge_conflict`, `combine_refused`): shared files that could be combined are written and staged; a refused `package.json` is left with its conflict markers; the lockfile is staged at the version of `M`. The merge stays in progress in the worktree. The builder resolves the files, stages them, and concludes the merge with `git commit`, which its allowlist permits. It is told to run the product's install command after it settled `package.json`, and never to edit the lockfile by hand.
- **A failed regeneration or install**: the merge is concluded, the output tail is in the item.

`openSyncRound` writes the verdict and the run state as in 6.4 without the code-written build report, and the task moves `risk -> building`. `handleBuilding` runs the fix unit `R<next>`:
- Before the builder step it calls `ensureSyncMerge(ctx, record)`: when the record says a merge should be in progress and neither `MERGE_HEAD` exists nor `M` is an ancestor of the head (a builder attempt lost the merge with `git reset` or `git stash`, or the worker crashed in between), it starts the merge again from the current head. Idempotent.
- The sync item of the prompt (`FIX_APPEND` gets a sync variant): what happened ("The default branch moved while this change was reviewed. The factory merged it into your branch."), the files both sides changed, what the other side changed in them (the patch of `B..M` for the common files, capped like the note of 5.6), the conflicted files, the refusal of a combine rule in words ("both sides added the dependency zod with different versions: ^3.22.0 here, ^3.23.8 on the default branch"), and the instructions: keep both changes working, resolve every conflict marker, run the tests, stage and commit; a merge in progress is concluded by that commit; do not use `git reset`, `git stash`, or `git restore --staged` while the merge is in progress; do not change anything the merge did not touch unless a test needs it.
- The tripwire, the denied-call limit, the budget gate, and the attempt loop apply unchanged.

A green integration goes to the scoped review.

### 6.7 The scoped review: only what changed since the reviewed head

`prepareBundle` (`handlers/reviewing.ts`), for round `r` where `syncRoundOf(r - 1)` exists:

1. The full diff is `host.diff(ws, ws.baseSha)`, which is `M..H'` (`H'` is the integrated head): the whole change against the current default branch.
2. `reviewDelta({ files: <that diff's files>, changedSinceReviewed: host.changedFiles(ws, R) })` (pure) keeps the files of the change whose content at `H'` differs from their content at `R`. These are exactly: the files both sides changed (merged by git or by the builder), the shared files that were combined, and everything the builder edited in the integration. A file of the change that the sync did not touch has the same content at `R` and `H'` and is left out.
3. The bundle is built from the kept files only (`files`, `diff.patch`, and the prompt diff are filtered before `shapeDiff`), with `scope` set (3.5) and `changedSinceLastReview` equal to the kept paths. The size limits of the diff apply to the kept files.
4. The reviewer prompt gets one fixed paragraph when `scope` is set: the change was approved at round `<reviewedRound>`; the default branch was merged in and the listed files changed since then; review these files and how they fit the rest of the change; do not report on files outside the list unless a listed file breaks them; the rest of the diff is on disk at the bundle's `diffPath` of round `<reviewedRound>`.
5. `planReviewers` is unchanged: `security` and `code` run; `ux` and `ui` run only when a kept file is a UI file, else their review of round `N` is carried forward by the existing rule. The "previous" reviews and findings come from round `N` (the last round with reviews on disk), not from the sync round, which has none.
6. An empty delta (the builder changed nothing and git's merge changed no file of the change) is caught earlier, in `advance`: the approval is carried as in 6.5.

The approver runs as for any round and writes `verdict-<r>.json` for `H'`. Changes requested open a normal fix round inside the fresh cycle that `cycleBase` started, so an integration has the usual `limits.maxApprovalRounds` before the task blocks. An approval goes to `risk`, where the head is classified and gated like any other. Status `integrated`.

This bounds the review by reusing the round machinery: one bundle, the same four reviewers under the same rules, one approver call, with a diff that is a subset of the change.

### 6.8 The Operator's approval and a moved default branch

Today `apptoria approve` merges the reviewed head even when the default branch moved, and a conflict is refused and left to the Operator. With this milestone `approveNow` checks the readiness first:
- up to date, already merged, or moved only in `brain/`: as today, through `mergeAndClose` (now under the merge lock, 6.11);
- moved, and the sync is on: write `pendingApproval` (who, when, the comments, `R`, and the risk level on record for `R`, or null when the Operator decided before a classification), record a notice event, move the task to `risk` (`human_review -> risk`; a task at `risk` stays), and answer `{ status: "syncing" }`. The CLI prints the lines of 9.2 and continues the run like `resume` (the runner or the foreground);
- moved, and the sync is off: as today.

`handleRisk`, after it recorded the gate check for the current head, with `pendingApproval` set:
- the round's sync had no builder (the approval was carried, 6.5) and the risk of the synced head is not higher than `pendingApproval.risk` (null counts as high: the Operator accepted any level): move `risk -> human_review` with `Approved by <name>; carried over the sync`, and call `mergeAndClose` as the Operator with a decision for `H` that has `carriedFromHeadSha: R` and the Operator's comments. Remove `pendingApproval`. A refused merge is recorded as today and the task stays at `human_review`. A default branch that moved again in the meantime is found by the fresh readiness check under the merge lock; the task stays in `risk` and syncs again;
- the risk rose: remove `pendingApproval`, move to `human_review` with the note `The risk rose from medium to high after the sync. Your approval was for the change before it. Review: <prefix> review T-0043`;
- the sync went to the builder: `pendingApproval` was already removed (6.4, 6.6); the task ends at `human_review` or `automerge` by the gate, like any change.

Why the approval may be carried (open point 1): the Operator approved the content at `R`. A `clean` or `shared` sync adds nothing to that content except keys that code combined by a fixed rule; the tests ran again on the result; the risk was assessed again and is not higher. Asking a second time adds a wait and no information, and with several changes waiting the Operator would approve, wait for a sync, and approve again for each. The record keeps both heads, so the audit shows what was approved and what merged. The hook's question (`gateClearsHead`) is answered for `H` by that record.

`apptoria reject` is unchanged: it opens a change request on the reviewed head; the default branch is dealt with when the fixed change comes back to `risk`.

### 6.9 Limits: no ping-pong
- **Per task**: `sync.maxPerTask` (3) syncs. At the limit `syncBeforeGate` answers `off`: the gate records `base_moved`, and the task waits at `human_review` with the note `Risk low, not merged automatically: the default branch moved since this change started (synced 3 times already). Waiting for your review`. The Operator's `approve` syncs once more.
- **Two tasks cannot hand the default branch back and forth**: a merged task is done and never syncs again, so every sync of a task is caused by another task finishing. N tasks of a product cause at most N - 1 syncs of the last one, and the limit cuts that at 3.
- **Between the gate and the merge**: the last check and the merge happen under the product merge lock (6.11), so two tasks cannot both pass the check and merge on top of each other unverified.
- **Integration rounds**: a fresh approval cycle with the usual round limit; the usual CI attempt limit; the task budget and the daily cap.
- **Turns keep the expensive case rare**: two tasks that both list a file do not run together, so case (d) needs a skipped turn, a file the plan did not list, or an overlap added by feedback.

### 6.10 What the gate records
- One `risk-gate` check per head that reached the gate, appended to `risk-gates.jsonl`; `risk-gate.json` is the latest. The check of a synced head has `sync: { n, round, kind, defaultSha, reviewedHeadSha }`.
- `risk.json` and `risks.jsonl` hold the classification of each head, as today.
- `decision.json` for the merge names the merged head, and `carriedFromHeadSha` when the Operator approved its predecessor.
- `sync.json` per sync round, `combine.json` when shared files were combined, `install.log`, the two verdicts of the round, and the CI report of the unit `R<round>`.
- Events: `Sync 1 started (shared): default branch at <sha>, 2 shared files`, `Sync 1: package.json combined (added dependencies: zod); lockfile regenerated`, `Sync 1 verified at <sha>; approval carried from round 1`, or `Sync 1 needs the builder (common_files): src/cart.ts`.

### 6.11 The product merge lock
`ProjectLocks.acquire` accepts a second name, `"merge"`. It is held for seconds, around "read the default branch tip, check the gate, merge":
- `handleAutomerge`: acquire (wait up to `sync.lockWaitMs`, 60 s), run the existing fresh gate check and `mergeAndClose` inside, release in `finally`. Not acquired: `queue.defer` for 60 seconds with the reason `another merge of this product is in progress` (the call the daily cap uses) and return `park`; with no queue (a foreground run) wait and retry once, then the same note.
- `approveNow` and the carried approval (6.8): the same around `mergeAndClose`.
- `applyProjectEntries` (the brain merge): around its own merge, inside the `brain` lock it already holds. Lock order is always `brain` then `merge`; a task merge takes only `merge`. No deadlock.

`mergeAndClose` itself does not change. The lock makes the check and the merge atomic among factory processes, which also ends two `git merge` commands running in the same checked-out tree at once. A hand merge by the Operator is outside it, as before; the hooks cover that.

### 6.12 Brain changes and the product lock
- A brain change is not a task and has no claim. Its commits touch only `brain/`.
- Plan entries under `brain/` are dropped (5.1), so no task waits because a plan mentions a brain file.
- At merge time a default branch that moved only in `brain/` is not synced (6.2).
- At build start the comparison of 5.6 is limited to the plan's entries, so brain commits add nothing to the note and cannot make a plan invalid; the branch is still moved to the tip, which is free.
- The tripwire treats a brain merge as a factory move (5.9).
- The learning step of a merged task runs after its claim was released, so a slow brain writer never holds files.

As built (WP4):
- `ProjectHost.mergeBase(project, { a, b })` was added for `B` (the merge base of `R` and `M`); the sync falls back to `workspace.baseSha` when git finds none.
- `syncBeforeGate` checks the switches before anything else, so with the sync off a default branch that moved only in `brain/` also gives `base_moved`, exactly as in milestone 6. With the sync on, `handleAutomerge` and the Operator's approval treat a move only in `brain/` as up to date too, so nothing loops between `automerge` and `risk`.
- A default branch that moves while the reviewed head is classified: the gate records `base_moved` for `R` and the risk step runs again at once, which syncs. So `risk-gates.jsonl` keeps the check of `R`, and the synced head gets its own classification and check (TO16). A move before the risk step is synced before any classification, so `R` gets no check of its own.
- A default branch whose new commits change no file (case a with commits) is synced as `clean`, since only a merge makes the head up to date.
- Every common shared file is computed from its three blobs, in any kind of sync, not only when it conflicts (7.3: a lockfile is never merged).
- `handleAutomerge` with no queue (a foreground run) retries the merge lock once, then leaves the task at `automerge` with a notice; `resume` continues it. `approveNow` answers the refusal `busy` when the lock is held. The brain revert merge takes the merge lock too.
- The approval is carried only from `verifying`; a green sync unit that goes to a preview first takes the review path.
- Tests of milestones 4 to 7 that move the default branch on purpose to check the milestone 6 behavior (O8, O10, TO10) run with `APPTORIA_SYNC=off`. O13 allows `commitFiles` in `sync/sync.ts` (the lockfile commit, 8.2).

As built (WP5):
- The builder's sync item is `SyncFixItem` (`machines/src/builder/prompt.ts`). It replaces the fix role lines and the `never` line, which reads "Never push, rebase, start a merge, ..." and says the factory started the merge, so the builder may conclude it with `git commit`. The item carries the compare patch of the common files (capped at 12000 characters) and the tail of a failed install (capped at 3000).
- A common shared file whose rule refuses is not in the left list of the record, so a refused `package.json` gives `combine_refused`, not `common_files`.
- A sync round that turned red with no builder (the tests failed on the combined tree) goes to the builder with reason `tests_failed`: the record gets `builder: true`, a failure record is written, and any pending approval is dropped.
- `ensureSyncMerge` starts the merge again when a `conflicted` record has no merge in progress and `M` is not an ancestor of the head (a crash or a builder that ran `git merge --abort`), re-staging the combined shared files, with a notice.
- The commit check of a sync round starts from the reviewed head, not from the last build's start.
- The reviewer's scope paragraph names the reviewed round and the kept files; it does not point to the full diff, since reviewers cannot read the run folder.
- An integration whose delta is empty (the builder kept every file of the change as reviewed) is carried by rule with `emptyDelta`, from `verifying`.
- A rule verdict after a sync with no builder whose head is not `syncedHeadSha` blocks the task at `risk`.
- The turn tick names the cause of a turn it gives (5.5): a row it releases itself, or else the last row of the product released between the waiting row's entry and its turn. A tick that runs between a task's move to `merged` and `handleMerged`'s own release no longer writes "the files it waited for are free" (TO1 showed it under load).

---

## 7. Shared-file combine rules (`core/src/shared-files.ts`, `sync/combine.ts`)

### 7.1 Which files, and when
The shared files of a product are `resolveSharedFiles` of its `brain/factory.json` (3.6). They matter in two places:
- **The turn check**: a plan entry that is a shared file holds nothing (5.1).
- **The sync**: a common file that is a shared file is combined by its rule instead of being sent to the builder (6.2 case c).

`combineSharedFiles(ctx, { ws, record, rules })` handles each common shared file from its three versions, read as blobs with `host.readFileAt` at `B`, `R`, and `M` (never from the working tree, so git's own merge result and line-ending conversion do not matter). It writes `combine.json` and returns, per file, the new text or a refusal. `host.resolveMergePaths(ws, [{ path, text }])` writes and stages the results.

### 7.2 `package_json` (`combinePackageJson`, pure)

```ts
export function combinePackageJson(input: { base: string | undefined; ours: string; theirs: string }):
  | { ok: true; text: string; added: { section: string; key: string }[] }
  | { ok: false; reason: PackageJsonRefusal; detail: string };
// PackageJsonRefusal: "invalid_json" | "not_additions_only" | "dependency_version_conflict"
//   | "dependency_section_conflict" | "script_conflict"
```

Sections: `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, `scripts`.

1. Parse the three texts. A text that is not a JSON object: `invalid_json`. A missing base (both sides created the file) counts as `{}`.
2. For each side, compare with the base. The side passes when every difference is a key added inside one of the sections (a section that did not exist at the base and now exists counts as its keys added). Any other difference (a changed or removed key in a section, any change outside the sections, a key order change is ignored) is `not_additions_only`, naming the first such difference.
3. Collect the added keys of both sides. The same key added by both in the same section with the same value is taken once. With different values: `dependency_version_conflict` (`zod: ^3.22.0 here, ^3.23.8 on the default branch`) or, in `scripts`, `script_conflict`. The same package added in two different dependency sections: `dependency_section_conflict`.
4. The result starts from the text of `theirs` (the default branch): parse it, add our added keys to their sections. A dependency section that was sorted by key in `theirs` stays sorted; otherwise the keys are appended. Script keys are appended in our order. Serialize with the indentation of `theirs` (detected from its first indented line; two spaces when none), its line endings, and its final newline.

A refusal sends the sync to the builder with `detail` in the item (6.6). The risk rules still see the combined file as part of the change (M3 for dependency keys, H8 for scripts), so combining never lowers a risk.

### 7.3 `lockfile` (never merged)

The lockfile of the default branch (`M`) is taken as the starting point, and the product's own package manager regenerates it from the combined `package.json`. `lockfileCommands(pm)` (pure):

| Package manager (from the lockfile at `M`, as verification detects it) | Regenerate and install |
|---|---|
| npm | `npm install` |
| pnpm | `pnpm install --no-frozen-lockfile` |
| yarn | `yarn install` |
| bun | `bun install` |

`brain/factory.json` `files.regenerate` replaces the command (for a product with its own install script, or a registry mirror). `verify.install` is not used here: it is usually the frozen form, which refuses a changed manifest. The command runs once per sync, in the task worktree, through the `CommandRunner`, with the environment and network rights verification's install has. It both rewrites the lockfile and updates `node_modules`, so the tests that follow run against what the lockfile says.

After the command: the lockfile is staged and committed by code (6.3 step 5). A lockfile that did not change is fine (the added dependency was already locked). A non-zero exit, a timeout, or another modified tracked file is `regenerate_failed` and goes to the builder with the output tail.

A lockfile is handled this way whenever it is a common file, also when `package.json` was not combined (both sides changed only the lockfile): the version of `M`, then the command. A product with a `package.json` rule and no lockfile runs the command too, to install.

### 7.4 `append_lines` (index files a product lists)

For a file such as a routes index or a barrel file that the product added to `files.shared`.

1. `onlyAddedLines(base, side)` (pure) must hold for both sides: the base's lines appear in the side in the same order and nothing else was removed or changed (a longest-common-subsequence check equal to the base's length). Lines are compared without their line ending. A missing base counts as empty.
2. When either side fails: refused (`not_additions_only`), to the builder.
3. Otherwise `host.unionMerge({ base, ours, theirs })` runs `git merge-file -p --union` on three temporary files inside the factory data folder and returns the text: the lines of both sides, ours first where both added at the same place; an identical line added by both at the same place appears once. The result keeps the line endings of `theirs`.

Code does not know whether the combined index is correct; the tests that always follow decide (7.5).

### 7.5 After a combine
- The install of 7.3 when the product has a package manager.
- Verification runs again in full: the commit check, lint, types, and the tests (6.4).
- Green with no builder: the approval is carried and the gate runs for the new head (6.5).
- Red: back to the builder with the failed check and what was combined (6.4).

---

## 8. Ports and adapters

### 8.1 `FileClaimStore` (`core/src/ports.ts`), `SqliteFileClaimStore`

```ts
/** Who holds which files of a product, and the line of tasks that wait. Phase 1: SQLite. */
export interface FileClaimStore {
  /** The turn check in one transaction (5.4 step 4). */
  enter(input: { ref: TaskRef; projectId: string; planVersion: number; entries: ClaimEntry[] }):
    Promise<{ claim: FileClaim; blockers: ClaimBlocker[] }>;
  get(ref: TaskRef): Promise<FileClaim | undefined>;
  /** Open rows by default, in line order. */
  list(tenantId: string, filter?: { projectId?: string; statuses?: ClaimStatus[] }): Promise<FileClaim[]>;
  /** The blockers of a task now (status, the CLI). Empty for a holding or released row. */
  blockers(ref: TaskRef): Promise<ClaimBlocker[]>;
  /** Adds entries to a holding row (built files, a new plan); returns the open claims they overlap. */
  addEntries(ref: TaskRef, entries: ClaimEntry[], planVersion?: number): Promise<ClaimBlocker[]>;
  skip(ref: TaskRef, by: string): Promise<FileClaim | undefined>;
  release(ref: TaskRef, reason: "merged" | "cancelled"): Promise<boolean>;
  /** Promotes every waiting row of the product that nothing ahead blocks; returns them. */
  promote(ref: ProjectRef): Promise<FileClaim[]>;
  markStaleNotified(ref: TaskRef): Promise<void>;
}
```

Every method that changes a row runs in one `BEGIN IMMEDIATE` transaction and uses the pure functions of `core/src/turns.ts` for the overlap, so the store holds no rule of its own. In phase 2 the same interface sits on Postgres with a row lock per product.

### 8.2 `ProjectHost` additions (`LocalGitProjectHost`)

```ts
/** Files changed between two commits, limited to `paths` (files, or folders as prefixes) when given. No worktree needed. */
compare(project: Project, input: { from: string; to: string; paths?: string[]; patch?: boolean }): Promise<{
  files: { path: string; oldPath?: string; status: "added" | "modified" | "deleted" | "renamed";
    additions: number; deletions: number; binary: boolean }[];
  patch?: string;
}>;
/**
 * Merges the default branch at `targetSha` into the workspace branch. `commit: false` leaves a
 * clean merge staged and uncommitted. A fast-forward is taken when the branch has no commit of
 * its own. Factory identity, hooks off. On GitHub: "update branch".
 */
mergeDefaultInto(ws: Workspace, input: { targetSha: string; message?: string; commit?: boolean }): Promise<
  | { status: "up_to_date" | "fast_forwarded" | "merged"; headSha: string }
  | { status: "ready" }
  | { status: "conflicts"; files: string[] }>;
/** Writes these files in a merge in progress and stages them. */
resolveMergePaths(ws: Workspace, files: { path: string; text: string }[]): Promise<void>;
/** Commits a merge in progress whose paths are all resolved. Throws when unmerged paths remain. */
concludeMerge(ws: Workspace, input: { message: string }): Promise<{ headSha: string }>;
/** Whether a merge is in progress, its unmerged paths, and files of `check` with a conflict marker. */
mergeState(ws: Workspace, check?: string[]): Promise<{ inProgress: boolean; unmerged: string[]; markers: string[] }>;
/** `git merge-file -p --union` over three texts. */
unionMerge(input: { base: string; ours: string; theirs: string }): Promise<string>;
/** The first-parent commits of the default branch from `from` to `to`, and whether `to` descends from `from`. */
defaultBranchMoves(project: Project, input: { from: string; to: string }): Promise<{
  forward: boolean; commits: { sha: string; committerEmail: string }[] }>;
```

`commitFiles` is reused for the lockfile commit after a regeneration (it stages only the paths it is given). `mergeReadiness`, `merge`, `diff`, `changedFiles`, `commitsSince`, `readFileAt`, and `listFiles` are used as they are.

As built (WP2): the seven methods and their types were added to `ports.ts` with the adapter in WP2, so each commit compiles. `unionMerge` turns CRLF into LF in the three texts before `git merge-file`, then gives the result the line endings of `theirs`, so mixed endings cannot make every line a conflict; it runs in a temporary folder under the host's `tempDir` (default: next to its empty hooks folder). `compare` passes paths as `:(literal,icase)` pathspecs after `--`, matching the case-insensitive keys of 5.1.

### 8.3 `ProjectLocks`
The name type becomes `"brain" | "merge"`. `FsProjectLocks` needs no other change: the file is `<tenant>--<project>--merge.lock` in `<home>/locks`, with the stale rules of the pid lock.

### 8.4 Fake engine and harness
No machine is added, so `SCRIPT_KEYS` does not change. The orchestrator harness gets `FakeFileClaimStore` only if an in-memory store is simpler than a temporary SQLite file for a test; the end-to-end tests use the real store and the real git host.

---

## 9. CLI, notices, and exit codes

`<prefix>` is the command prefix the CLI already prints (`corepack pnpm apptoria`). Exit codes: 0 done, 1 usage error or unknown id, 2 refused.

### 9.1 `apptoria turn`

`apptoria turn [T-NNNN] [--skip] [--json]`

| Form | Behavior and output |
|---|---|
| `apptoria turn` | The line of every product that has a waiting task. Header per product `shop: 2 waiting, 3 holding files`. One line per waiting task, in line order: `1  T-0043  waits for T-0041 (reviewing)  src/cart.ts, src/api/  since 10:14`. Then the holders that someone waits for: `T-0041  reviewing  holds 4 files  2 tasks wait`. Nothing waits: `No task waits for a turn.` Exit 0 |
| `apptoria turn T-0043` (waiting) | `T-0043 waits for its turn: place 1 in line for shop, since 2026-12-08 10:14.` Then `Behind: T-0041 (reviewing): src/cart.ts` (one line per blocker), then `Expected files (4):` with one path per line (`src/api/  (folder)` for a folder), then `Not counted (shared): package.json`, then `Skip the turn: <prefix> turn T-0043 --skip`. Exit 0 |
| `apptoria turn T-0043` (holding) | `T-0043 holds its files since 2026-12-08 10:20 (waited 6 min behind T-0041).` or `... (did not wait).` or `... (turn skipped by <name>).` Then the expected files, and `Waiting behind it: T-0047 (src/cart.ts)` when someone waits. Exit 0 |
| `apptoria turn T-0043` (other) | Released: `T-0043 is merged; it holds no files.` No row: `T-0043 has no expected files on record (state analyzing).` Exit 0. Unknown id: exit 1 |
| `--skip` | Under the task lock (5.7). `Turn of T-0043 skipped by <name>. It was behind T-0041 (src/cart.ts). It starts now from the current default branch; a collision is settled when the second of the two merges.` Then the hand-off line of `resume` (`Handed to the runner.` or the foreground run). Exit 0 |
| `--skip`, refusals | Not waiting: `T-0043 does not wait for a turn (state building).`, exit 2. Finished: `T-0043 is done.`, exit 2. `--skip` with no task id: usage, exit 1. The task lock is busy: `T-0043 is being moved by another process. Try again.`, exit 2 |

`--json` prints the claim rows and blockers. Only `--skip` changes anything.

### 9.2 Other commands

| Command | Change |
|---|---|
| `apptoria status` | The state group `awaiting_turn (n)` lists the tasks like any state. After `Waiting for you`, a block `Waiting for a turn (2)`: `  T-0043  shop  behind T-0041 (human_review, waits for you)  src/cart.ts, src/api/ (+2 more)  since 10:14`. The files are the common paths with the first task ahead, at most two, then the count. In `Waiting for you`, a task that others wait for gets the suffix `  [2 tasks wait for its files]` |
| `apptoria status T-NNNN` | After `Branch:`: `Expected files (4): src/cart.ts, src/api/ (folder), ...` (at most 8, then `(+n more): <prefix> turn T-NNNN`), and one `Turn:` line: `waiting, place 1 in line for shop, behind T-0041 (src/cart.ts)`; `started 10:20 after 6 min behind T-0041`; `did not wait`; `skipped by <name> at 10:16`. With a build start record: `Build start: default branch at a1b2c3d, 2 expected files changed since the plan (note: 01-spec/turn-note.md)` or `Build start: the plan no longer fit (src/cart.ts was deleted by T-0041); planned again`. With a sync: `Sync 1 (round 2): shared files combined (package.json: added zod), lockfile regenerated, tests passed, approval carried` or `Sync 1 (round 2): needs the builder (common_files): src/cart.ts`. With `pendingApproval`: `Approved by <name> at 10:31; merges after the sync` |
| `apptoria review T-NNNN` | For a change that was synced: one line per sync as above, and for a scoped round `Review round 3 covered 2 of 7 files: the ones that changed since round 1` |
| `apptoria approve T-NNNN` | Default branch moved: `The default branch moved since this change was reviewed (2 commits by T-0041).` `Syncing first. It merges under your approval when the tests pass and the risk is not higher; otherwise it comes back to you.` `Follow: <prefix> status T-0043`. Exit 0. Everything else unchanged (0 merged, 2 refused) |
| `apptoria resume T-NNNN` | For a task in `awaiting_turn`: `T-0043 waits for its turn behind T-0041. Skip the turn: <prefix> turn T-0043 --skip`, exit 2. Nothing runs. The one exception is a repair: when the task's claim already says `holding` (a crash before the move, section 11), `resume` finishes the move and continues |
| `apptoria cancel T-NNNN` | After the cancel line, when a task was promoted: `T-0043 starts: its turn came.` |
| `apptoria runner status` | `Turns: 2 tasks wait (shop)` when any |
| `apptoria doctor` | Turns and sync on or off and why (config, environment); per product: the stack key, the shared files in use, and a warning when `brain/factory.json` lists a shared file that does not exist; open claims whose task is finished (repaired by the next runner tick); a merge left in progress in a task worktree with no live run |
| `apptoria config` | The `turns` and `sync` blocks with their defaults |
| `apptoria new --stack web` | The created `brain/factory.json` has `"stack": "web"` |
| Hints (`hints.ts`) | `awaiting_turn`: `Waits for T-0041. Details: <prefix> turn T-0043`, then `Or skip the turn: <prefix> turn T-0043 --skip` |

Help text (`run.ts`) gains `turn`. `.env.example` gains `APPTORIA_TURNS` and `APPTORIA_SYNC`. The `Orchestrator` API gains `skipTurn(tenantId, taskId, by)`; `approveChange` can answer `syncing`. The exit code text gains `turn: 2 refused (the task does not wait)`.

### 9.3 Notices

| Level | When | Text |
|---|---|---|
| `info` | A task starts to wait | `Waits for its turn behind T-0041 (reviewing): src/cart.ts (+1 more). It uses no slot and spends nothing. Line: <prefix> turn T-0043. Skip: <prefix> turn T-0043 --skip` |
| `info` | The turn came | `Its turn came: T-0041 merged. It starts from the default branch at a1b2c3d.` plus, for dispatch `manual`, ` Continue: <prefix> resume T-0043` |
| `info` | The Operator skipped | `Turn skipped by <name>; it was behind T-0041 (src/cart.ts).` |
| `warn` | A building task's new files overlap another open claim | `New expected files overlap T-0047: src/cart.ts. Both go on; the second to merge is synced.` |
| `info` | The plan was found invalid at build start | `The plan no longer fits the default branch (src/cart.ts was deleted by T-0041). Planning again; you are asked only if the scope changes.` |
| `warn` | Waiting past `staleNoticeHours` behind a task that waits on the Operator, once a day | `T-0043 has waited 26 h behind T-0041, which waits for you (human_review). Decide: <prefix> review T-0041. Or skip the turn: <prefix> turn T-0043 --skip` |
| `info` | A sync with no builder finished | `Synced with main at a1b2c3d (package.json combined: added zod; lockfile regenerated). Tests passed. No new review.` |
| `info` | A sync went to the builder | `The default branch changed files this change also touches (src/cart.ts). Back to the builder to integrate; the reviewers look only at what changed.` |
| `info` | A pending approval was dropped | `Your approval of T-0043 was for the change before it was integrated. It comes back to you after the review.` |
| `warn` | The sync limit was reached | Part of the existing `human_review` note (6.9) |

Notices are internal. The task id prefix is added by the terminal and the runner as for every notice.

As built (WP6):
- `apptoria turn` lives in `cli/src/turn-command.ts`; the renderers it shares with `status`, `status T-NNNN`, and `review` are in `cli/src/turn-view.ts`. `--skip` takes `--foreground`, like `resume`. The holder header reads `shop: 2 waiting, 3 holding files` (tasks that hold files).
- `resume` on a task in `awaiting_turn` calls the new `Orchestrator.finishTurn(tenantId, taskId)`, which runs the move of 5.5 step 2 only when the claim already holds; otherwise it refuses with exit code 2 and the skip command. `finishTurn` is the repair of section 11 and never skips a turn.
- `status T-NNNN` adds `Syncs: n of at most 3` after the sync lines, and a merged decision carried over a sync reads `approved at <head> and carried over the sync`, so both heads are on screen. A wait shorter than a minute reads `after less than a minute`. The failure class `none` (an overlap at a sync) is shown as `no fault`.
- `approve` names the refusal `busy`: `Another merge of this product is in progress. Approve again in a minute`.
- `doctor` prints `Turns:` and `Sync:` with the switch that turned them off, and one `Shared files (<project>):` line per product (the shared files in use, the stack key, a product switch, a listed shared file missing on the default branch, an unreadable `brain/factory.json`), the open claims of finished tasks, and task worktrees with a merge in progress and no live run. `config` prints the `turns` and `sync` blocks with their defaults.
- The fake engine's builder step gained `append` (text added at the end of a file) and a `{{taskId}}` placeholder in that text and in `commit`, so one script gives each task of the runner its own line (`examples/fake-run/turns/script-guide.json`). Without it, two tasks of one runner run the same scripted builder and the second one's change would be empty. The two dependency tasks of the smoke still need one script each (a JSON object cannot be appended to), so the smoke restarts the runner with the first one's script and runs the second in the terminal at the same time.
- TX2 regenerates the lockfile with the product's `files.regenerate` command (`node tools/lock.js`, as in TO2) instead of real npm, so it stays offline on both platforms; TG7 covers real npm. The smoke product also sets `verify.install` to that command, because the fake builder writes no `node_modules`.

---

## 10. Cost controls
- **Waiting is free.** No lease, no worker, no model call. The turn check, the claim rows, promotion, the build start comparison, and the note are code.
- **A new plan after a wait** costs one analysis round and one plan step, at most `turns.maxReplans` (1) times per task, under the task budget.
- **A `clean` or `shared` sync** costs verification time (install, lint, types, tests) and one classifier call for the synced head, under its cap, the task budget, and the daily cap through the existing `gate`. No reviewer, no approver, no builder.
- **An integration** costs one builder run, the reviewers that apply (two, or four when a UI file changed) on a diff limited to the files that changed, one approver call, and one classifier call. It is bounded by the round limit, the CI attempt limit, and the task budget.
- **At most 3 syncs per task.**
- **Not done yet**: reusing the classifier's answer when the patch of the synced head is byte-identical to the reviewed one (case b). It would save one call per sync; it needs a patch hash in the risk record and is left out to keep the gate simple.
- A task with no budget left for the classifier after a sync gets `classifier_unavailable` and waits for the Operator, as today.

---

## 11. Concurrency, crash safety, and failure analysis

Every step writes its record before it moves the task, and every handler starts by reading the records, as in the earlier milestones.

| Situation | What happens |
|---|---|
| Two tasks reach the turn check at the same moment | `enter` is one write transaction each; the second sees the first's row. Exactly one holds, the other waits |
| The worker dies after `enter` and before the move | The rerun calls `enter` again: a `holding` row moves to `building`, a `waiting` row is recomputed |
| The task ahead merges while the turn check of the next runs | Either the check sees the row still open and the task waits, then `promote` (in `handleMerged`, or the next runner tick) moves it; or the row is already released |
| The process dies after the merge and before the release | The claim stays open; `handleMerged` on the rerun releases it; a runner tick releases the claim of any task past `merged` |
| The process dies after the row became `holding` and before `awaiting_turn -> building` | The runner tick finishes the move; without a runner, `apptoria turn`, `status T-NNNN`, and `resume` show it and `resume` on the task (state `awaiting_turn`, row `holding`) finishes the move instead of refusing |
| A waiting task is cancelled | Its row is released; tasks behind it are promoted |
| The task ahead is cancelled | The same; the waiting task starts from the default branch as it is, with no note when nothing changed |
| Turns are switched off while tasks wait | The runner tick moves them to `building` |
| The worker dies during the branch refresh at build start | The rerun finds the head at the default tip and records the refresh |
| The worker dies after `sync.json` (started) and before the merge | The rerun finds status `started` and repeats from step 2; `mergeDefaultInto` finds nothing merged |
| The worker dies with the merge staged and not committed | The rerun finds `MERGE_HEAD`; `mergeDefaultInto` answers `ready` or `conflicts` from the index (it checks `mergeState` first) and the steps repeat; the combine is recomputed from blobs, so it gives the same text |
| The worker dies after the merge commit and before the round was opened | Status `merged` with `syncedHeadSha`; the rerun runs the install if its log is missing and opens the round |
| The worker dies after the verdict of the sync round and before the run state | `openSyncRound` writes the verdict first; the rerun finds the verdict for round `next` with `decidedBy: "factory"` and the same `R`, and writes the run state |
| The worker dies during the install | The command runs again; installs are repeatable |
| The builder loses the merge (`git reset`) | The sync commit check fails with the sentence; the next attempt's `ensureSyncMerge` starts the merge again |
| The default branch moves again during the verification of a sync | Back at `risk`, the readiness check finds it; a second sync (limit 3) |
| The default branch moves between the gate and the merge | The merge lock prevents it among factory processes; a hand commit by the Operator in that second is merged over as today, and the post-merge hook does not apply to factory merges |
| Two tasks reach `automerge` together | One takes the merge lock and merges; the other, after the lock, finds the default branch moved and goes back to `risk` to sync |
| The merge lock holder dies | The pid lock is stale and taken over, as for the brain lock |
| A sync is in progress and the Operator cancels | The cancel stops the worker as today; the worktree and the branch are removed, the merge in progress with them; the claim is released |
| The Operator approves while a sync of the same task runs | The task lock is busy; `approve` answers as it does today for a running task |
| The Operator rejects with `pendingApproval` set | `rejectNow` removes `pendingApproval` |
| A product's `brain/factory.json` is invalid | The turn check and the sync use the profile defaults and record one notice event; `doctor` names the problem |
| A plan lists a file under a shared file's name in another folder | It holds its file; only exact shared paths are left out |
| A restored backup | Claim rows come back with the database; a waiting task whose blocker is finished is promoted by the first runner tick; a worktree with a merge in progress does not exist anymore and is recreated from the branch, so the sync restarts from its record |
| An older build opens the database | Refused by the newer-schema guard |

---

## 12. Windows specifics
- **Paths**: `affectedFiles` may arrive with backslashes; step 1 of 5.1 normalizes them. Git prints forward slashes; every path stored in a claim, a record, or a note uses forward slashes. Comparison keys are lower case on every platform (open point 5). A drive letter or a leading slash in a plan path is refused.
- **Case-only renames**: on a case-insensitive file system `git` cannot check out two paths that differ only by case. The key rule makes two tasks that name such paths wait for each other, which is what the file system needs.
- **Line endings**: the combine rules read the three versions as blobs and write the result with the line endings of the default branch's version, so `core.autocrlf` cannot turn a combine into a whole-file change. The `append_lines` check compares lines without their ending. `git merge-file` on CRLF input is test TG6.
- **Commands**: the regenerate and install commands run through the `CommandRunner`, which already starts `npm`, `pnpm`, and `yarn` through the shell (`npm.cmd`). No `bash`-only syntax in any command the factory builds.
- **Locked files**: an install in the task worktree can fail while another process holds a file in `node_modules` (an editor, antivirus, a screenshot server). Previews run in their own worktrees (milestone 6), so they do not hold these files. A failed install goes to the builder with the output; the smoke reports whether it happens.
- **Merge state in a linked worktree**: `MERGE_HEAD` lives in `.git/worktrees/<name>/` of the product repo; the host asks `git rev-parse --git-path MERGE_HEAD` and never builds the path by hand (test TG3).
- **Long paths**: the temporary files of `unionMerge` live in `<home>/tmp` with short names.
- **The merge lock** is a pid lock file like the brain lock, with the boot-time rule of milestone 3.
- **Hooks**: factory git commands run with an empty hooks folder. The builder's concluding `git commit` runs the product's `pre-commit` hook if it has one, like every builder commit (test TG4 for `pre-merge-commit`).
- **CI**: every adapter test with real git and the two Done tests run on `windows-latest` and Linux.

---

## 13. Security
- **Who can skip a turn**: only `apptoria turn --skip`, a command typed by the Operator. `skipTurn` is referenced by one CLI file (import-boundary test TO13). No agent tool, handler, or timer calls it.
- **Plan paths are data.** They are normalized, refused when absolute or outside the repository, compared as strings, and printed. They are never passed to a shell, and only `host.compare` passes them to git, after `--` and as literal pathspecs (`:(literal)`), so a plan cannot make git read outside the repository or expand a glob.
- **The sync never touches the default branch.** It writes to the task worktree and the task branch. The only writer of the default branch is still `ProjectHost.merge` through `mergeAndClose`, after the gate.
- **A synced head gets its own gate check and its own classification** (decision 0022). The carried approval verdict is written by code only when the sync had no builder and the head is the commit code made; a test pins that `decidedBy: "rule"` with a sync record is refused when the head differs from `syncedHeadSha`.
- **The Operator's carried approval** is written only from `pendingApproval`, which only `approveNow` writes, and only when the risk did not rise and no builder ran. The record names both heads.
- **Combining never lowers a check.** The combined `package.json` is part of the diff the risk rules read (M3, H8), the lockfile is regenerated by the same package manager verification installs with, and the tests run again.
- **Commands** for the regeneration come from a fixed table or from `brain/factory.json`, which no agent can write. Install scripts of new dependencies run on the Operator's PC, as they already do when verification installs.
- **The tripwire still catches the builder.** It fires for a default branch that went backwards or gained a builder-made commit; it no longer fires for the factory's own merges. This is a deliberate narrowing (open point 4), with tests for each side.
- **The builder gains no tool and no git command.** It concludes a merge that code started, with `git add` and `git commit`. `merge`, `checkout`, and `push` stay refused.
- **Nothing is pushed.** No code in this milestone imports `ProjectPublisher`.
- **Client output**: none added. Claim files, turn notes, sync records, and notices are `internal`. The turn note holds diffs of product code and goes only to the builder.
- **Inside the factory folder** (decision 0015). New writes: one table, run folder files, a lock file in `<home>/locks`, temporary files in `<home>/tmp`, merge commits on task branches.

---

## 14. Test plan (no API key, Linux and Windows)

Helpers: `turnRepo()` creates a temporary product with `package.json` (scripts `test`: `node --test`, no dependencies), a `package-lock.json`, `src/a.txt`, `src/b.txt`, `docs/guide.md`, a `vendor/` folder with two tiny local packages (`left`, `right`, each a `package.json` and an `index.js`) for `file:` dependencies, and `brain/factory.json` with `"stack": "web"`. The orchestrator harness scripts builder steps that write files and commit, as in milestone 6. Tests of milestones 1 to 6 keep their end states: one task per product, so no turn and no sync; the tripwire tests keep their builder-moved case.

**core**
- TK1 `normalizePlanPath`: backslashes, `./`, `//`, a trailing `/`, `/*`, `/**`; refusals for an absolute path, a drive letter, `..`, `.git`, a glob, `.`; `brain/` dropped; the key is lower case NFC; an existing folder named without a slash becomes a folder.
- TK2 `planClaimEntries`: shared files dropped with their reason, duplicates by key, the limit, an empty list.
- TK3 `entriesOverlap`: file and file (equal, different case, different), file and folder (inside, the sibling `src/api2` against folder `src/api`, outside), folder and folder (nested both ways, disjoint).
- TK4 `claimBlockers`: the three-task example of 5.2 (T3 waits behind the waiting T2); released rows ignored; another product ignored; the common paths listed.
- TK5 `planValidity`: V1 (deleted, renamed away), V2 (created by another task), V3 (an emptied folder), and the cases that stay valid (modified, a new file in a named folder, an untouched plan).
- TK6 `renderTurnNote`: the list, the caps per file and in total, the truncation line; `renderReplanFeedback` holds the reasons and the "keep the scope" sentence.
- TK7 `resolveSharedFiles`: the web defaults, an unknown stack, `sharedDefaults: false`, a product entry that replaces a default rule, a subfolder `package.json`. The `brain/factory.json` schema: `stack`, `files`, unknown keys rejected.
- TK8 `combinePackageJson`: each side adds a different dependency; both add the same one with the same version; different versions (refused); the same script with different commands (refused); a dependency in two sections (refused); one side bumps a version or edits `name` (refused); a section that did not exist at the base; sorted sections stay sorted; tab indentation, CRLF, and the final newline are kept; invalid JSON.
- TK9 `onlyAddedLines`: additions at the start, middle, and end; a removed line; a changed line; an empty base; CRLF against LF.
- TK10 `classifySync`: one case per row of 6.2, a rename counted under both names, `brain/factory.json` not brain-only, case-insensitive common paths.
- TK11 `reviewDelta`: files of the change that differ from the reviewed head are kept, the rest left out, an empty result.
- TK12 `builderMovedDefaultBranch`: a factory merge (no trip), a commit with the builder email on the first-parent chain (trip), a branch that went backwards (trip), this task's own commit (trip).
- TK13 schemas: `FileClaimSchema`, `ClaimFileSchema`, `TurnStartSchema`, `SyncRecordSchema` bounds; `VerdictSchema` accepts `factory`; `RunStateSchema` with the three new fields; the config blocks and the two environment switches; `lockfileCommands` for the four package managers.

**machines**
- TA1 the plan prompt holds the new affectedFiles instruction and `PLAN_PROMPT_VERSION` changed; `validatePlan` rejects an absolute path and `..` with the path in the message, and accepts a folder with a slash.
- TA2 the builder prompt holds the `changed_since_plan` block when given and not otherwise, for an increment unit only.
- TA3 the builder prompt for a sync item: the three variants (clean merge of common files, a conflict in progress, a refused combine) with their fixed instructions; no "never merge" contradiction (the role line of a sync unit says the factory started the merge).
- TA4 the reviewer prompt holds the scope paragraph when the bundle has a scope, with the reviewed round and the file list.
- TA5 prompt snapshot tests and prompt version change detection for the plan, the builder, and the reviewers.

**adapters**
- TQ1 migration 7 from a milestone 6 database file: the table exists and existing rows are untouched. `SqliteFileClaimStore`: `enter` twice for one task keeps the `seq`; two tasks with a common file (one holds, one waits); two with none (both hold); `promote` in line order and the chain (a promoted row blocks the next); `skip`; `release` and a second `release`; `addEntries` returns overlaps; `blockers`.
- TQ2 two store instances on one database file calling `enter` for overlapping plans at the same time: exactly one holds.
- TG1 `compare` in a real temporary repo: statuses including a rename, limited to a file path and to a folder path, a path with a space, with and without the patch; a path that looks like a glob is taken literally.
- TG2 `mergeDefaultInto`: a fast-forward for a branch with no commit; a clean merge commit with the factory identity; `commit: false` leaves it staged; conflicts listed; `up_to_date`; called again with a merge in progress it answers from the index.
- TG3 `mergeState`, `resolveMergePaths`, `concludeMerge` in a linked worktree on both platforms: `MERGE_HEAD` found, a resolved merge committed with two parents, `concludeMerge` refuses with unmerged paths, conflict markers found only at the start of a line.
- TG4 a `git commit` that concludes a conflicted merge in a repo with the milestone 4 hooks installed is not refused by `pre-merge-commit`.
- TG5 `defaultBranchMoves`: the first-parent commits with committer emails; `forward: false` after a reset.
- TG6 `unionMerge`: both sides added lines at different places and at the same place; identical added lines; CRLF input, on both platforms.
- TG7 the regenerate command with real npm, offline: a worktree whose `package.json` gained `left` and `right` as `file:` dependencies; `npm install` exits 0, rewrites `package-lock.json` to hold both, and leaves `package.json` unchanged. Required when `CI` is set; skipped with a notice where npm is missing.
- TG8 `FsProjectLocks` with the name `merge`: its own file, independent of `brain`, the wait, the stale takeover.

**orchestrator**
- TO1 the first Done criterion (section 15.1).
- TO2 the second Done criterion (section 15.2).
- TO3 no overlap: two tasks of one product with different files both hold and build at the same time (two live leases); two tasks of different products with the same path do not wait.
- TO4 shared files do not count: both plans list `package.json` and different source files; neither waits.
- TO5 a folder: a plan that names `src/api/` and a plan that names `src/api/orders.ts` wait for each other in either order; two files in the same folder do not.
- TO6 the wait takes no slot: with one slot and T2 waiting behind T1, an unrelated T3 is claimed while T1 runs; T2 has no lease and no spend between the two transitions.
- TO7 the line: T1 holds `a`, T2 waits for `a` and `b`, T3 waits for `b` behind T2; T1 merges, T2 starts, T3 still waits; T2 merges, T3 starts.
- TO8 release on cancel: a cancel of the holder starts the next; a cancel of a waiting task lets the one behind it move up.
- TO9 skip: `skipTurn` moves the task to `building`, records who, and keeps its entries; the task ahead then merges first and the skipping task is synced at merge time (case d: builder and a scoped review). `skipTurn` on a task that does not wait is refused.
- TO10 build start: a waiting task's branch is moved to the default tip (`workspace.baseSha` updated, `turn.json` written); the builder request holds the note with the other task's change to the common file; a task that did not wait and whose default branch did not move gets no note; a task with commits is not refreshed.
- TO11 an invalid plan: the task ahead deletes a file the waiting plan lists; the turn comes, the task goes `building -> analyzing` with the fixed feedback, the plan step runs once more, the task builds with the new plan without waiting again; a second invalidity blocks.
- TO12 preview feedback that adds a file another task holds: the task does not wait, one `warn` notice, a `turn` event with `overlap`.
- TO13 import boundary: `skipTurn` is referenced only by `cli/src/turn-command.ts`; `mergeDefaultInto` only under `orchestrator/src/sync/` and `turns/start.ts`.
- TO14 the tripwire: another task's automatic merge during a builder step does not block the build and leaves one notice event; a builder step scripted to move the default branch still blocks with the existing note.
- TO15 sync case (a'): the default branch gains a brain-only commit after the review; no sync, the gate succeeds for the reviewed head, the task merges.
- TO16 sync case (b): the default branch gains a commit in another file; the sync round is opened with the code-written build report, verification runs, the approval is carried (`verdict` by `rule` for the new head), the classifier is asked again (a new request captured by the fake engine), the gate check has the `sync` field and the new head, no reviewer request is made, and the task merges automatically. `risk-gates.jsonl` holds both checks.
- TO17 sync case (b) with failing tests after the merge: the builder is called with the sync item and the failed check, then a scoped review runs, then the task merges.
- TO18 sync case (c) refused: both sides add `zod` with different versions; the builder gets the refusal text; a scoped review follows.
- TO19 sync case (d): both tasks change `src/a.txt` in different lines (git merges cleanly): the builder is called, the review bundle of the next round has `scope`, holds only `src/a.txt` out of the change's three files, and only `security` and `code` are asked.
- TO20 sync case (d) with a real conflict: the merge stays in progress; a builder scripted to resolve and commit yields a two-parent commit; a builder scripted to leave a marker fails the commit check with the sentence; a builder scripted to run `git reset` gets the merge again on the next attempt.
- TO21 the limit: with `sync.maxPerTask: 1`, a second move of the default branch leaves the task at `human_review` with `base_moved` and the note of 6.9.
- TO22 switches: `sync.enabled: false`, `env.syncOff`, and the product's `files.sync: false` each give the behavior of milestone 6 (`base_moved`, `human_review`); `turns.enabled: false`, `env.turnsOff`, and `files.turns: false` each build at once with no row.
- TO23 the Operator's approval: a medium-risk change whose default branch moved in another file: `approveChange` answers `syncing`, the sync runs, the task merges with a decision for the new head that has `carriedFromHeadSha`; the same with a risk that rises to high after the sync ends at `human_review` with the note and no merge; the same with a sync that needs the builder drops the approval.
- TO24 `automerge` finds the default branch moved: the task goes back to `risk` and syncs; with the merge lock held by another process the task is deferred and merges later.
- TO25 crash safety: kill after `enter` and before the move (both outcomes); kill after the claim became `holding` and before the move out of `awaiting_turn` (the tick finishes it); kill at each step boundary of 6.3 (after `sync.json`, with the merge staged, after the merge commit, after the verdict, during the install) and assert one sync, one merge commit, and the same end state.
- TO26 `TurnKeeper.tick`: releases the claim of a finished task, promotes, finishes a half-done move, moves waiting tasks on when turns are off, and sends the stale notice once per day (fake clock) only when the task ahead waits on the Operator. The runner loop calls it every tick and a throwing tick does not stop the loop.
- TO27 claim growth: a builder that changes a file the plan did not list adds a `built` entry after the unit is verified, and a later task that lists that file waits.

**cli, in process**: `turn` for no waiting task, a line of two, a waiting task, a holding task (waited, did not wait, skipped), a released task, and an unknown id; `--skip` with its output and each refusal; `--json`; the `status` block and the suffix in `Waiting for you`; `status T-NNNN` lines for each turn and sync case; `approve` with a moved default branch; `resume` on a waiting task; `doctor` and `config` lines; the hints.

**cli, child processes** (need `dist`; required when `CI` is set; temp `APPTORIA_HOME`, fake engine)
- TX1 the first Done criterion through the real CLI and the runner daemon on both platforms, with `examples/fake-run/turns`: two tasks on one file, `apptoria status` shows the block, `runner status` shows one lease, both end `done`, and `git log` of the product shows two merge commits and no conflict.
- TX2 the second Done criterion through the real CLI with real npm and `file:` dependencies: two tasks each add one dependency, both are approved, the second prints the sync lines, and the default branch ends with both dependencies in `package.json` and `package-lock.json` and passing tests.
- TX3 `apptoria turn T-NNNN --skip` on a waiting task starts it; exit codes of the refusals.

CI stays as it is. No test contacts a model provider, a package registry, or GitHub.

---

## 15. The Done criterion as end-to-end tests

Both use the real `SqliteTaskStore`, `SqliteFileClaimStore`, `LocalGitProjectHost`, `FsProjectLocks`, and the runner loop with a test clock, plus the fake engine. Product: `turnRepo()`.

### 15.1 TO1: two tasks that touch the same file

"The second waits without using a slot, starts from the updated default branch after the first merges, and both reach the default branch with no conflict for the Operator to resolve."

Script: for T1, an analysis with no question, a plan with one increment and `affectedFiles: ["docs/guide.md"]`, a builder step that appends the line `one` to `docs/guide.md` and commits, and the default review, approval, and risk answers (documentation only: low risk). For T2 the same with the line `two`, also appended at the end of the file (so a merge of two branches from the same base would conflict). The runner has 2 slots.

Steps and assertions:
1. Create T1 and T2, hand both to the runner, and tick until T1 is in `building` and T2 has settled.
2. T2 is in `awaiting_turn` with the note that names T1 and `docs/guide.md`. `file_claims` has T1 `holding` and T2 `waiting`. The live leases are exactly one (T1). T2's events hold `plan_ready -> awaiting_turn`; one `info` notice says it waits.
3. A third task T3 of the same product with `affectedFiles: ["src/b.txt"]` is created: it is claimed and builds while T2 waits, so two leases are live and neither is T2's. (This shows the waiting task does not use a slot and does not block others.)
4. Tick until T1 is `done`. T1 merged automatically. In the same pass or the next tick T2 is in `building`; its row is `holding` with `turn_at`.
5. T2's worktree head, before its builder step, equals the default branch tip (the merge of T1, or of T3 if it merged first), and `run.json` `workspace.baseSha` equals it. `01-spec/turn.json` has `waited: true`, `behind: ["T-0001"]`, `refreshed: true`, and `docs/guide.md` under `changed`. The builder request captured by the fake engine contains the `changed_since_plan` block with the line `one`.
6. T2's cost between `awaiting_turn` and `building` is zero, and it had no lease in that time (the lease history of the task).
7. Tick until T2 is `done`. It merged automatically: its branch was up to date, so no sync record exists and no `human_review` transition appears in the events of T1 or T2.
8. The default branch holds `docs/guide.md` with both lines `one` and `two` and `src/b.txt` from T3, the product's tests pass at the tip, every claim is `released`, and no task is `blocked` or at `human_review`.

As built (WP3): T3's builder waits until T2 is done, so T1 and T2 merge first and step 5 sees the merge of T1. T3 then merges last from a branch that is behind the default branch. Without the merge-time sync of WP4 the gate sends it to `human_review` (`base_moved`), and the test approves it as the Operator, so the end state of step 8 holds. WP4 removes that approval from the test: T3 must sync and merge on its own.

As built (WP4): T3 is synced (`clean`: no common file), verified again, carried, and merged on its own; the test asserts no `human_review` for any of the three tasks.

### 15.2 TO2: two tasks that each only add a dependency

"They run at the same time and both reach the default branch, with the lockfile regenerated and the tests passing."

Script: T1's plan lists `package.json` and `src/a.txt`; its builder step adds `"left": "file:./vendor/left"` to `dependencies`, updates the lockfile, changes `src/a.txt` to use it, and commits. T2's plan lists `package.json` and `src/b.txt`; its builder adds `"right": "file:./vendor/right"` the same way. The product's `brain/factory.json` sets `files.regenerate` to `node tools/lock.js`, a script of the fixture that writes `package-lock.json` from `package.json` and links the two vendor packages into `node_modules`, so this test needs no package manager binary (TG7 and TX2 cover real npm). The product's test imports both packages when both are present. The classifier answers low; rule M3 makes both changes medium, so both wait for the Operator.

Steps and assertions:
1. Create T1 and T2 and tick. Both are `holding` (the only common plan path is the shared `package.json`), and at one moment two leases are live: they run at the same time. Neither is ever in `awaiting_turn`.
2. Both stop at `human_review` with risk medium.
3. `approveChange(T1)`: merged (the default branch had not moved).
4. `approveChange(T2)`: the answer is `syncing`; `run.json` has `pendingApproval` with risk `medium`. Drive on.
5. `06-risk/sync/round-2/sync.json`: kind `shared`, `common` is `package.json` and `package-lock.json`, `shared` has `package.json` `combined` (added `right`) and `package-lock.json` `regenerated`, `builder: false`. `install.log` shows the regenerate command with exit 0.
6. The synced head has a `package.json` with both `left` and `right` and a lockfile that names both. `verdict-2.json` is by `factory`, `verdict-3.json` is an approval by `rule` for the synced head. No reviewer, approver, or builder request was made after T2's first approval (the fake engine's request log); one classifier request was made for the new head.
7. The CI report of unit `R2` passed: the tests ran on the combined tree.
8. The gate check for the synced head is `action_required` with `risk_medium` and has the `sync` field; `decision.json` is an Operator approval for the synced head with `carriedFromHeadSha` equal to the head the Operator approved; T2 is `merged`, then `done`.
9. The default branch tip holds both dependencies, the regenerated lockfile, both source changes, and passing tests. Its history has two task merge commits. No task was `blocked`, and the Operator ran exactly two commands.

TX1 and TX2 repeat the two through the real CLI and the daemon.

---

## 16. Smoke procedure on the Operator's Windows PC

Run from the factory folder in PowerShell. Test apps live in `..\testing-ground`. This milestone installs nothing new. `examples/fake-run/README.md` (Turns section) is the procedure to run; in short:

1. Update and check, no key needed: `runner stop`, `git pull`, `corepack pnpm install`, `corepack pnpm build`, `corepack pnpm apptoria doctor`. Expected: `doctor` is ready and prints `Turns: on` and `Sync: on`.
2. A test product with the fake engine (temporary `APPTORIA_HOME`, `APPTORIA_AGENT_RUNNER=fake`, the scripts of the example), `runner start`.
3. Two tasks on the same file. Expected: `apptoria status` shows the second under `awaiting_turn` and in the block `Waiting for a turn` with the first task and the file; `runner status` shows one of three slots used. When the first is done, the notice `Its turn came` arrives and the second finishes on its own. `git log --graph` of the product shows two merges.
4. `apptoria turn`, `apptoria turn T-0002`, and, in a second round, `apptoria turn T-0002 --skip` while the first task still builds. Expected: the skipped task starts at once; the one that merges second shows `Sync 1 ... needs the builder` in `status T-NNNN` and still ends merged or waiting for review, with no conflict to resolve by hand.
5. Two tasks that each add a dependency, with the scripted regenerate command. Approve the first, then the second. Expected: the second prints the sync lines and merges on its own a moment later; `package.json` on the default branch has both.
6. Real run, small and bounded (optional, needs the API key and the network; expect $6 to $12): in a product made with `apptoria new --stack web`, two tasks that each add one small dependency and use it in different files, queued together. Report: whether both ran at once, the time the sync took (the install), whether `npm install` regenerated the lockfile without touching `package.json`, the cost of the second classifier call in `apptoria cost --by machine`, and whether anything asked the Operator to resolve a conflict.
7. Clean up: `runner stop`, remove the test data folder and the test repos' hooks, as in the other smokes.

---

## 17. Draft decision record

`brain/decisions/0026-file-turns.md`, status `proposed` until the Operator accepts it. Its text is in that file; in short: tasks of one product take turns on the files their plans name, waiting costs nothing and takes no slot, only the Operator skips a turn, a moved default branch is synced at merge time instead of handed to the Operator, shared files are combined by fixed rules and the lockfile is regenerated, and a synced head gets its own risk-gate check.

---

## 18. What does not change

- The risk rules, the classifier, `decideGate`, `gateAllowsMerge`, `gateClearsHead`, and the gate texts. A synced head goes through all of them like any head.
- `mergeAndClose` and `ProjectHost.merge`: one merge path, gate first, a merge commit, nothing pushed. Its callers take a lock around it.
- The merge hooks in product repos and `apptoria gate`.
- Leases, the claim query, the capacity rule, the worker, the hand-off, the crash limit, and the task lock. The runner tick gains one call.
- The builder's guard and every policy. No agent gets a new tool or git command. No machine is added; `factory.config.ts` is untouched.
- The analysis, the questionnaire, the plan approval rules, and the plan renderers. The plan prompt changes one instruction.
- Verification discovery and the checks. A sync round is verified by the same handler with three more commit-check rules.
- The reviewers and the approver: same machines, schemas, and round rules. A scoped round gives them a smaller diff and one paragraph.
- Previews (milestone 6): their worktrees are pinned commits and are not affected by a sync; feedback keeps its path.
- Learning and brain changes; the brain lock. A brain merge takes the merge lock for its own merge.
- The budget rules, the daily cap, the retry rule of decision 0018, the spend ledger, backup, and publish.
- `apptoria plan`, `answer`, `review`, `reject`, `preview`, `brain`: same commands, flags, and exit codes.
- Dependencies, the Dockerfile, and CI.

---

## 19. Risks and the phase 2 and 3 check

| Risk | Mitigation |
|---|---|
| The plan's file list is wrong (too short, too broad) | Too short: the merge-time sync catches the collision, and built files are added to the claim. Too broad: the prompt asks for the narrowest list, the repository root is refused, the Operator can skip |
| A task parked with the Operator stalls the line | The status block, the suffix on the task that others wait for, the 24 hour notice, `turn --skip` (open point 2) |
| A waiting task is never moved (a crash between release and promotion) | The row is the truth; the runner tick repairs every half-done move; `doctor` lists open claims of finished tasks |
| The combined `package.json` is wrong | Only added keys are combined; anything else goes to the builder; the tests always run; the risk rules still see the file |
| The lockfile regeneration needs the network or fails | As verification's install already does; a failure goes to the builder with the output, then to the Operator through the usual limits; `files.regenerate` for products with special needs |
| The carried approval hides a behavior change from the Operator | Carried only for a sync with no builder, passing tests, and no higher risk; both heads recorded; alternative in open point 1 |
| A narrower tripwire misses a builder that moves the default branch | The guard refuses the commands first; the tripwire still fires on the builder identity or a backwards move; tests for both sides |
| The builder mishandles a merge in progress | Fixed instructions, a commit check that names the problem, the merge restarted by code on the next attempt, the attempt limit |
| The scoped review misses a problem in a file outside the delta | The file is byte-identical to what was approved; the tests ran on the whole; the reviewers may read any file in the worktree |
| Syncs in a row for a busy product | Turns keep overlapping tasks apart; the merge lock; 3 syncs per task |
| A new state breaks an exhaustive map somewhere | The compiler; the state has no handler, so the driver, the runner, and the reaper ignore it |
| Git behaves differently on Windows (merge state in a worktree, CRLF) | TG3, TG6, TG7 on `windows-latest`; the smoke |
| Scope against the 4 to 5 days | WP4 and WP5 are the largest; `append_lines` and the stale notice are the first to move to a follow-up if a package runs over |

Does this force a redesign in phase 2 or 3? No:
- A claim is a row per task with entries and a place in line. On Postgres `enter` and `promote` become transactions with a row lock per product; the interface does not change.
- The sync is "update the pull request branch": `mergeDefaultInto` maps to the host's update-branch call, a conflict to a pull request that needs changes, and the combine rules run in the worker's checkout as they do now.
- The product merge lock is a merge queue of length one. A hosted merge queue replaces it, and the "verified head is the tree that lands" property is what such a queue provides.
- The gate check per head is already the shape of a check run on a commit; a synced head is a new commit with its own check.
- Turns do not depend on where a task runs: the check happens when a plan is approved, the release when a task merges. Container workers call the same two functions.
- The Operator's `turn --skip` and the carried approval are single functions that a dashboard calls in phase 2.

---

## 20. Implementation plan: work packages in order

One PR, one commit (or a short series) per work package. Gate after every package, from the factory folder: `corepack pnpm lint`, `corepack pnpm typecheck`, `corepack pnpm test`, all green on Linux and Windows, plus the named tests. Do not start a package while the previous gate is red. Estimate: 4 to 5 days.

**WP1. Core schemas and pure rules** (sections 3, 5.1, 5.2, 5.6 validity and note, 5.9, 6.2, 6.7 delta, 7.2, 7.4)
`core/src/turns.ts`, `shared-files.ts`, `sync.ts`; the state `awaiting_turn` and the edges; the `brain/factory.json`, config, and environment blocks; the run state, verdict, bundle, decision, gate, and failure record additions; the port types in `ports.ts`; the exhaustive maps the new state touches (status order, hints default).
Gate: TK1 to TK13; every existing test green. Pure code only. About half a day.

**WP2. Store, git, and the lock** (3.1, section 8)
Migration 7; `SqliteFileClaimStore`; the seven `ProjectHost` methods in `LocalGitProjectHost`; the lock name `merge`.
Gate: TQ1, TQ2, TG1 to TG8 on both platforms. If TG3 or TG4 fails on Windows, stop and report before going on. About three quarters of a day.

**WP3. Turns in the task flow** (sections 4, 5; 9.3 notices of turns)
The plan prompt and `validatePlan`; `enterBuild` in `resumeAfterPlan`; `releaseClaim`, `promoteWaiting`, `skipTurn`; `handleMerged` and the cancel paths; `TurnKeeper` and the runner tick; `prepareBuildStart` with the refresh, the validity check, the new plan path, and the note; the builder's `changed_since_plan` block; the tripwire rule; claim growth in `advance`; `compose.ts` wiring of the store.
Gate: TA1, TA2, TO3 to TO14, TO26, TO27, the turn part of TO25, then TO1. After this package the first Done criterion holds in tests. About one day.

**WP4. Merge-time sync without the builder** (6.1 to 6.5, 6.9 to 6.12, section 7)
`syncBeforeGate`, `classifySync` wiring, `combineSharedFiles` with the three rules and the regeneration, `openSyncRound`, the code-written build report, the sync commit check, `carryApproval`, `automerge -> risk`, the merge lock in `handleAutomerge` and the brain merge, `recordGate` history and the `sync` field.
Gate: TO15, TO16, TO21, TO22, TO24, the sync part of TO25. About one day. If it must be split: 4a cases (a') and (b) with the carried approval, 4b the shared-file rules and the regeneration.

**WP5. Integration by the builder, the scoped review, and the Operator's approval** (6.6 to 6.8)
The merge left in progress and `ensureSyncMerge`; `SyncFixItem` and the builder's sync role lines; the red-after-sync path; `reviewDelta` in `prepareBundle` and the reviewer paragraph; `pendingApproval` in `approveNow` and the carried merge in `handleRisk`.
Gate: TA3 to TA5, TO9, TO17 to TO20, TO23, then TO2. After this package both Done criteria hold in tests. About three quarters of a day.

**WP6. CLI surface** (section 9)
`turn-command.ts`; the `status` block and suffix; `status T-NNNN`, `review`, `approve`, `resume`, `cancel`, `runner status`, `doctor`, `config`, hints, help, the exit code text; `examples/fake-run/turns` (scripts and app), because TX1 to TX3 use it.
Gate: the in-process CLI tests, TX1 to TX3 on both platforms. About half a day.

**WP7. Docs, template, decision**
`docs/task-lifecycle.md` (the state, the nine arrows, the turn rules, the sync in the risk section, the run folder); `docs/operations.md` (a section "File turns and syncing": the commands, the shared files, the switches, what to do when a task waits behind one that waits for you); `docs/architecture.md` (the merge row); `docs/build-plan.md` milestone 7 as delivered; README; `.env.example`; the web template's `brain/factory.json` and `brain/stacks/web.md`; `examples/fake-run/README.md` (Turns section); draft decision 0026; a note in decision 0022's consequences is left to the Operator when 0026 is accepted.
Gate: full suite on Linux and Windows CI, image job green, `scripts/check-text.mjs` green, then the Operator's smoke (section 16). About half a day.

Milestone review before closing: confirm section 19's "no redesign" answers against the merged code; that a waiting task never held a lease in any test; that no merge happened without a gate check for exactly the merged head; that `mergeAndClose` did not change (its callers did); that the risk rule fixtures of milestone 4 pass unchanged; that `skipTurn` has one caller; and that both Done criteria hold on the Operator's PC: two tasks on one file finish one after the other with no conflict to resolve, and two tasks that each add a dependency both land with a regenerated lockfile and passing tests.
