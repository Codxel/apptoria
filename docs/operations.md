# Operations

How to run the factory day to day on the Operator's machine (phase 1): the background runner, logs, updating, spend, backup and restore, publishing, autostart, the automatic merge with its hooks, new products, the intake channel, learning, local previews, file turns with syncing at merge time, and accepting review findings. Commands are written as `corepack pnpm apptoria ...`, run from the ApptorIA folder (the old name `factory` still works for now, decision 0024); the CLI prints its own hints with the new name. Design: [design/milestone-3.md](design/milestone-3.md), [design/milestone-4.md](design/milestone-4.md), and [design/milestone-5.md](design/milestone-5.md), [design/milestone-6.md](design/milestone-6.md), and [design/milestone-7.md](design/milestone-7.md), and [design/milestone-8.md](design/milestone-8.md). Decisions: `brain/decisions/0019` to `0023`, `0025` (proposed), and `0026` (proposed).

Everything below writes inside `APPTORIA_HOME` (default `.apptoria` in the factory folder), except: a merge into a product's local default branch (`apptoria approve`, or the factory's automatic merge of a low-risk or bounded medium-risk change, section 8), a brain change merged into a product's local default branch (section 11), the two merge hook files in each product's git folder (section 8), a new product repo made with `apptoria new --dir` (section 9), a copy of each backup to `APPTORIA_BACKUP_DIR`, preview worktree entries in a product's git folder (section 12), merge commits on task branches when a change is synced with its default branch (section 13), and a push to a remote (`apptoria publish`). Nothing is ever pushed except by `apptoria publish`.

## 1. The background runner

The runner is one local process that picks up tasks handed to it and runs up to `limits.maxConcurrentTasks` (3) at once, each in its own worker process and worktree. It keeps running when the terminal closes.

```powershell
corepack pnpm apptoria runner start      # starts it in the background; prints its pid and log file
corepack pnpm apptoria runner status     # pid, slots in use, running tasks, the queue, today's spend; exit 4 if not running
corepack pnpm apptoria runner stop       # finishes the steps in flight, then stops (waits up to 600 seconds)
corepack pnpm apptoria runner stop --now # stops at once; the steps in flight run again later
corepack pnpm apptoria runner restart    # stop, then start (after an update)
```

- **Who runs a task.** When a runner is running, `task`, `resume`, `answer`, `plan --approve`, `approve`, and `reject` hand the run to it and return at once (`T-NNNN is queued for the runner (N of 3 slots in use)`). With no runner they run in the terminal, as before. `--foreground` keeps a run in the terminal; `task --queue` queues it even with no runner (start one later). A foreground run also takes a slot, so the runner starts fewer tasks meanwhile.
- **Waiting for a turn takes no slot either.** A task whose plan names a file another task of the product holds waits in `awaiting_turn` with no lease (section 13); `apptoria status` lists it under `Waiting for a turn (N)`, and `runner status` prints `Turns: 1 task waits (<project>)`.
- **Human waits stay with you.** Questions (`awaiting_answers`), plan approval (`plan_review`), and the decision on a change that did not merge on its own (`human_review`) take no slot and are never answered by the runner. `apptoria status` lists them under `Waiting for you (N)` with the next command for each, and a `human_review` task with its level (`[risk high]`, `[risk medium]`, or `[risk low: <why it did not merge on its own>]`). After you answer, the task goes back to the runner. The risk classification and the automatic merge of a low-risk change run in the runner, like any other step (section 8).
- **Tasks from before milestone 3** (and any run you interrupt in the terminal) are `manual`: the runner never picks them up. `apptoria resume T-NNNN` hands one to it. A task that milestone 3 parked at `risk` stays `manual` after the update and is listed under `Waiting for you`: `approve` or `reject` it as before, or `resume` it to classify it and let a low-risk change merge on its own.
- **Leases.** Every run, in the runner or in a terminal, holds a lease in the database and heartbeats it every 20 seconds. A lease that stops heartbeating for 90 seconds is reaped and the task runs again from its last completed step. A task whose worker crashes twice in a row (`runner.maxAbandons`, default 2) is blocked with the log line instead of retried again; the first retry waits a minute.
- **Restart and reboot.** Task state lives in SQLite and every step is re-entrant, so after `runner stop --now`, a crash, or a reboot, `runner start` continues each task from its last completed step. Nothing else is needed.
- **Cancel.** `apptoria cancel T-NNNN` stops a running task first (up to 30 seconds), then cancels it as before.
- **Settings.** `limits.maxConcurrentTasks` sets the slots (`runner start --slots <n>` overrides it for one runner). `runner.pollMs`, `runner.leaseSeconds`, `runner.maxAbandons`, and `runner.crashRetrySeconds` in `factory.config.ts` are optional.

Do not pipe the output of `runner start` (for example into `Tee-Object`): on Windows the runner inherits the pipe, so the command waits until the runner stops. Redirecting to a file, or no redirection, is fine.

If the background runner does not survive closing the terminal on your machine, run it in its own window instead, and minimize the window: `corepack pnpm apptoria runner start --foreground`.

## 2. Logs and notices

All runner files live in `<APPTORIA_HOME>/runner/`:

| File | What it holds |
|---|---|
| `runner.json` | The live runner: pid, host, build, start time |
| `runner.log` | The runner's own log: claims, leases, housekeeping, errors |
| `notices.jsonl` | One JSON line per notice: a task waiting for you, blocked, done, merged automatically, or deferred, warnings, and a hand merge of a factory branch the hooks noticed |
| `tasks/T-NNNN.log` | One log per task run by the runner |

```powershell
corepack pnpm apptoria runner logs                       # last 40 lines of runner.log
corepack pnpm apptoria runner logs --task T-0003         # one task's log
corepack pnpm apptoria runner logs --notices --lines 20  # the latest notices
corepack pnpm apptoria runner logs --follow              # keep printing new lines (Ctrl+C to stop)
```

Logs never contain a key or a token: known secret shapes are scrubbed before a line is written. The runner rotates `runner.log` over 5 MB (three old copies) once an hour and deletes the logs of finished tasks after 30 days. The audit log of each task stays in `<APPTORIA_HOME>/runs/T-NNNN/` (see [task-lifecycle.md](task-lifecycle.md#audit-log)).

**Desktop notifications (milestone 8).** On Windows the runner also shows a toast, so you hear about a task with no terminal open: when a task waits for you (answers, plan approval, a preview to try, merge approval), is blocked, or is done, and once a day when today's spend passes 80 percent of the daily cap. Each toast is short, in the task language, names the display title, and carries the next command (`Run: corepack pnpm apptoria answer T-0007`; a block names its exact command, for example `resume T-0007 --add-budget 1.00`). The toast comes from `powershell.exe -NoProfile -NonInteractive` with a fixed script (`Windows.UI.Notifications`, or a tray balloon when that is not available), started detached and stopped after 10 seconds; the task text reaches it only through environment variables, never as part of the script. Nothing is installed. On other systems, or when PowerShell cannot start, nothing is shown and `runner.log` says why once. Turn them off with `notifications: { desktop: false }` in `factory.config.ts`, or for one session with `APPTORIA_NOTIFICATIONS=off`; `apptoria config` shows which applies.

Other housekeeping the runner does on its own: a reminder notice for a task that waits on answers longer than `limits.answerReminderDays` (7), and `blocked` after `limits.answerBlockDays` (14); and the daily backup (section 5).

When something fails, send the output of `corepack pnpm apptoria runner status`, `corepack pnpm apptoria runner logs --lines 80`, and `corepack pnpm apptoria status T-NNNN`. None of them contains a key or a token.

## 3. Updating the factory

```powershell
corepack pnpm apptoria runner stop
git pull
corepack pnpm install
corepack pnpm build
corepack pnpm apptoria runner start
corepack pnpm apptoria doctor
```

A runner started before an update keeps running the old build; `apptoria status` and `runner status` print `The runner is running an older build. Restart it: ... runner restart`. The merge hooks call the built CLI, so `corepack pnpm build` also updates what they run; `apptoria hooks status` shows a product whose hooks need rewriting (section 8). Database migrations are additive: an older build keeps working against a newer schema it understands, and a database newer than the build stops the build with a clear error instead of corrupting data.

## 4. Spend

- **Per task:** `--budget <usd>` on `apptoria task`. Without it the budget depends on the task kind (milestone 8, decision 0028): feature $8, bugfix $5, chore $5, new product $25. `budget.defaultByKind` in `factory.config.ts` overrides a kind (for example `budget: { defaultByKind: { feature: 12 } }`); `limits.taskBudgetUsd` is only used for a kind with no default. `apptoria task` prints the budget and where it came from (`Budget: $8.00 (default for feature)`), and `intake/input.json` records it as `budgetSource`.
- **A reserve before each step.** A step starts only when the task has at least the typical cost of that step left: analysis $1.50, plan $2.00, light analysis and plan $0.60, plan refresh $0.40, bounded adjust $0.60, build $3.00, fix $1.50, each reviewer $0.35 (the reviewers that run together reserve the sum), approver $0.30, scope ruling $0.30, risk classifier $0.20, learning $0.40, preview note $0.15, answer interpretation $0.05 (`answer`). `budget.stepReserveUsd` in `factory.config.ts` overrides a class (for example `budget: { stepReserveUsd: { build: 4 } }`). When the reserve does not fit, the task is blocked before the step starts, so no step is cut halfway and nothing done so far is lost. The note gives the exact command, with the missing amount rounded up to the next $0.50:

  ```text
  Budget reserve: the next step (build) needs about $3.00 and $2.47 is left. Nothing done so far is lost. Run: apptoria resume T-0042 --add-budget 1.00
  ```

  `corepack pnpm apptoria resume T-NNNN --add-budget <usd>` raises the budget and continues the task. A step the engine still cuts at the budget keeps what it committed, and its note gives the same command. The daily cap below works as before.
- **Making the plan of a stopped task smaller (decision 0030).** A resume keeps the approved plan exactly as it was. To finish a blocked task with less, give the Operator's words with the resume:

  ```powershell
  corepack pnpm apptoria resume T-0042 --reduce-scope "leave the saved filters out"
  corepack pnpm apptoria resume T-0042 --add-budget 2 --reduce-scope "only the status filter"
  ```

  One bounded Supervisor call (mode `reduce`, reserve class `adjust`, $0.60) writes the smaller plan, and code checks it before it counts: the parts already built (verified, or with commits) come first and unchanged, with the text of their criteria; every other part is only dropped or shrunk (fewer acceptance criteria, or a criterion narrowed); nothing is added (no part, no criterion, no scope line, no affected file, no capture), every out-of-scope line stays, and something must really be left out. An answer that breaks a rule gets one retry with the problems; a second one fails the command with the reason, and the task and its plan stay as they were (the added budget stays). The reduced plan is saved as the next plan version (`spec.v<N>.json` keeps the old one, `01-spec/reduce/v<N>/reduce.json` records the Operator's words and what was dropped and shrunk, and an event says so), and it is recorded as an Operator decision for the reviewers and the approver. The command prints the parts kept, dropped, and shrunk. It asks for no new plan approval, because it only makes a plan the Operator already approved smaller, and then the task resumes as a normal resume does (to review at once when every part left is built). It works only on a `blocked` task whose plan is approved and still has parts to build; adding scope to a stopped task goes through preview feedback or a new task.
- **Per day, all tasks together:** `limits.dailyBudgetUsd` in `factory.config.ts` ($30). `APPTORIA_DAILY_BUDGET_USD` overrides it; `0` or `off` disables it. At the cap a task is not blocked: it waits until local midnight with the note `Daily spend cap reached`, and the runner continues it then by itself (a terminal run prints the reason; resume it after midnight or raise the cap). The runner starts no new task while over the cap.
- **Which cap `status` shows (milestone 8).** The runner records the cap it runs with and where it comes from when it starts. `apptoria status` and `apptoria runner status` show that cap: `Today: $3.20 of $30.00 (the runner's cap, from limits.dailyBudgetUsd)` (or `from APPTORIA_DAILY_BUDGET_USD`, or `from no setting`). With no runner, the line shows the value this shell would use and says so: `(this shell; no runner)`. A runner started before milestone 8 recorded no cap; restart it to see its cap.
- **It is a soft cap.** Steps already running when the cap is reached finish, so the overshoot is bounded by the per-step caps of the steps in flight (each step's cap is the smallest of the machine's `maxBudgetUsd`, the task's remainder, and the day's remainder). The monthly spend limit on the API key stays the hard stop.
- **Where the money went:**

  ```powershell
  corepack pnpm apptoria cost                       # today, last 7 days, this month, all time, top tasks
  corepack pnpm apptoria cost --by task --period week
  corepack pnpm apptoria cost --by machine --since 2026-12-01 --until 2026-12-07
  corepack pnpm apptoria cost T-0003                # budget, spend by machine, every step with model, tokens, and cost
  corepack pnpm apptoria cost --rebuild             # rescan the run folders into the spend ledger
  ```

  The meta files in each run folder are the truth; the spend ledger in the database is rebuilt from them with `--rebuild` (the first runner start does it once). Supervision, `review`, `cost`, `backup`, `publish`, `status`, and `doctor` call no model and cost nothing.

## 5. Backup and restore

`apptoria backup` writes one folder `<APPTORIA_HOME>/backups/<id>/` with:
- `factory.db`: a consistent snapshot of the database (`VACUUM INTO`, safe while tasks run), checked with `PRAGMA integrity_check`.
- `runs/`: every task's audit log, with a SHA-256 per file in `files.jsonl`.
- `learned/`: the factory-wide lessons the factory learned (`learned/brain/`) and the ones reverted (`learned/removed/`); `--verify` and `restore` cover it.
- `projects/<project>.bundle`: a git bundle of every registered product with all its branches and tags. Uncommitted changes in a product are not included; the manifest says `dirty` so you know.
- `manifest.json`: what is in it, its sizes and hashes, `complete` or `partial`, and any task that was running at the time.

Not included, on purpose: `.env` (recreate it from `.env.example`), worktrees (rebuilt from the branches), the agent settings folder, temp files, browsers, and other backups.

```powershell
corepack pnpm apptoria backup                 # back up now; copied to APPTORIA_BACKUP_DIR when set
corepack pnpm apptoria backup --to E:\backups # copy to this folder instead (it must exist)
corepack pnpm apptoria backup --no-mirror     # local only
corepack pnpm apptoria backup --list          # local backups with time, status, size, and trigger
corepack pnpm apptoria backup --verify <id>   # check every file against its hash
```

- **Off-machine copy.** Set `APPTORIA_BACKUP_DIR` in `.env` to an external drive or a synced cloud folder. The folder must exist (the factory does not create drive roots) and must not be inside `APPTORIA_HOME`. If it is missing or the copy fails, the local backup stands and the command exits 2 with a warning.
- **Daily.** The runner takes a backup whenever the newest complete one is older than `backup.intervalHours` (24), so also right after it starts when none is recent. With the runner stopped there is no daily backup; `apptoria status` shows `Last backup: ...` and warns after 48 hours.
- **Retention.** The newest 7 complete local backups (`backup.keep`) and 30 off-machine (`backup.keepOffMachine`) are kept; the only complete backup is never deleted.
- **Exit codes:** 0 complete, 2 partial or the off-machine copy failed, 1 failed.

**Restore** never writes over the live data:

1. Restore into an empty folder:
   ```powershell
   corepack pnpm apptoria backup restore <id or path> --into D:\apptoria-restored
   ```
   It checks the hashes, copies `factory.db` and `runs/`, recreates each product as a git repository under `<into>\projects\<project>` (checked out on its default branch), points the products at those folders (`--keep-locations` keeps the original paths instead), and ends any lease or runner left live in the copy.
2. Stop the runner (`corepack pnpm apptoria runner stop`), point `APPTORIA_HOME` at the restored folder in `.env` (or swap the folders), and recreate `.env` from `.env.example` if it was lost.
3. Check it: `corepack pnpm apptoria status`, then `corepack pnpm apptoria doctor`.
4. Continue: `corepack pnpm apptoria runner start`, or `corepack pnpm apptoria resume T-NNNN`. A missing worktree is recreated from the task branch on the next run; a task that was running when the backup was taken reruns its current step.
5. Merge hooks: a restored product has no hooks yet (hooks are not part of a git bundle), and a product kept at its old location still has hooks that point at the old data folder. `corepack pnpm apptoria hooks status` shows `not installed` or `installed, out of date`; `corepack pnpm apptoria hooks install --all` rewrites them, and the next task of a product does it too.

`APPTORIA_HOME` must be on a local disk: SQLite in WAL mode does not work on a network share, and a cloud-synced folder can corrupt a live database. `apptoria doctor` warns about a network path. A synced folder is fine as the backup target.

### Removing old task records

`apptoria prune <T-first> <T-last>` removes the records of finished tasks in an inclusive id range, for example the trial tasks of the first days:

```powershell
corepack pnpm apptoria runner stop
corepack pnpm apptoria prune T-0001 T-0007          # lists id, state, spend, and title; removes nothing
corepack pnpm apptoria prune T-0001 T-0007 --yes    # backup first, then removes them
corepack pnpm apptoria runner start
```

- **Listing first.** Without `--yes` it only lists the tasks of the range and says what it would refuse. Ids in the range that do not exist are skipped.
- **Refusals.** It removes nothing while the runner is running, or while any task of the range is not `done` or `cancelled` (it names each one with `apptoria cancel T-NNNN`), or is held by another process. There is no option to force it.
- **Backup first.** With `--yes` it takes a normal backup (the same as `apptoria backup`, copied to `APPTORIA_BACKUP_DIR` when set), verifies it, and prints its folder. If the backup fails or does not verify, nothing is removed. To get the tasks back, restore that backup into a new folder (section 5).
- **What goes.** Every database row of those tasks, in one transaction: the task, its events, leases, spend, failure records, brain entries, intake items, previews, and file turns. After the transaction commits, their files inside `APPTORIA_HOME`: `runs/T-NNNN/`, the runner's task logs, and any leftover worktree folder of the task or of its previews under `worktrees/`. Product repositories and their branches are never touched, and nothing outside `APPTORIA_HOME` is. A product repository may still list a removed worktree; `git -C <repo> worktree prune` clears that, and a task branch that stays can be deleted by hand.
- **Spend totals.** The spend of the removed tasks drops out of `apptoria cost` and of the daily cap: the totals are what the database still holds. The command prints how much spend history it removed; the backup keeps it.
- **Ids.** A removed id is never given again: the next task gets the number after the last one ever handed out, and the command prints it.
- **Exit codes:** 0 removed or only listed, 2 refused (nothing removed) or a file could not be removed (the rows are gone; delete the named files by hand once nothing uses them), 1 the backup failed (nothing removed).

## 6. Publishing a product

Nothing goes to GitHub on its own. `apptoria publish <project>` is the only code path that pushes, only you run it, and the runner, workers, and agents never do.

1. Create an empty repository yourself (private recommended).
2. Set your own git name and email in the product repo (once): the delivery is authored by you, never by the factory.
   ```powershell
   git -C <product folder> config user.name "Your Name"
   git -C <product folder> config user.email "you@example.com"
   ```
   A global git identity works too. Without one, publish refuses and prints these commands.
3. Check what would be delivered, then deliver:
   ```powershell
   corepack pnpm apptoria projects                     # products, locations, remotes, last publication
   corepack pnpm apptoria publish demo-app --url https://github.com/<you>/<repo>.git --dry-run
   corepack pnpm apptoria publish demo-app             # shows the delivery and asks Push? [y/N]
   ```
   `--url` adds the remote (`origin`, or `--remote <name>`) after you confirm; later publishes need no flag.

**What it delivers: the product only.** Publish delivers the product and everything it needs to run, never the factory's internal elements (decision 0020, amended on 2026-12-07). It does not push your local history. It builds one delivery commit:

- **Files**: the files of the default branch tip, minus the factory-internal paths. Today that is the `brain/` folder at the repo root (decisions, lessons, glossary, `factory.json`); the list lives in one place, `INTERNAL_DELIVERY_PATHS` in `packages/core/src/delivery.ts`. Your working tree, your index, and your local branches are never touched.
- **Parent**: the remote branch tip, fetched first, so every push is a fast-forward. When the remote has no branch yet, the first delivery is a root commit. The last delivered commit is kept in the local ref `refs/apptoria/delivery/<branch>`.
- **Message**: neutral: `Release <YYYY-MM-DD>` by default, or `--message "<text>"`. A message that names a task id, the factory, its notes, or a model is refused.
- **Author and committer**: your git `user.name` and `user.email` from the product repo.
- **Tag**: `--tag <name>` also tags the delivery on the remote. A tag the remote already has on another commit is refused; tags are never moved.

The screen before `Push? [y/N]` shows the number of files delivered, the internal paths left out, the parent, the message, and the author. When the delivered files equal the remote tip's files (for example only `brain/` changed), it says `up to date, nothing to deliver` and pushes nothing. `--dry-run` shows the same screen and pushes nothing; `--yes` skips the question (required without a terminal).

Task branches, brain branches, local tags, and the local history never leave the machine: `--branch` and `--tags` are refused, because every other ref carries that internal history.

Warnings on the screen:
- **The remote has commits that did not come from your deliveries** (someone pushed to it): the delivery still parents on them so the push is a fast-forward, but its files are your local default branch, so what those commits changed and your branch lacks is undone in the delivered files. Bring their changes into your branch first to keep them.
- **The remote history already contains `brain/`** from a publish made before this change, when publish pushed the local history: the new delivery leaves `brain/` out, but the old commits keep it, along with their factory messages. Rewriting the remote history (or starting a new repository) is the Operator's call; publish never force-pushes.

Before pushing it refuses: a URL with a password or token in it, the factory's own folder as the product, and a default branch whose files include `.apptoria/`, `factory.db`, or a secret file (`.env`, `.env.*` other than examples, key files), anywhere, `brain/` included: those are refused, never silently left out. A push the remote rejects (for example the remote branch moved while you were publishing) exits 2 with what to do; publish again.

**Sign-in.** Without `GITHUB_TOKEN`, git uses your own sign-in (Git Credential Manager on Windows, or the SSH agent for an SSH URL). With `GITHUB_TOKEN` in `.env` and an `https://github.com/` remote, the token goes to that one git process as environment config, never in the URL, a command-line argument, or git config on disk. Use a fine-grained token limited to the product repositories with Contents read and write. Token publishing needs git 2.31 or later; `apptoria doctor` prints the version. Every attempt is recorded and shown by `apptoria projects`.

## 7. Autostart at logon

The factory never installs autostart. `corepack pnpm apptoria runner autostart --print` prints what to do for this machine. On Windows: save the two printed lines (`cd /d "<factory folder>"` and `corepack pnpm apptoria runner start`) as `apptoria-runner.cmd` in your Startup folder (`Win+R`, `shell:startup`, Enter). Remove the file to turn it off. If you use `APPTORIA_HOME` or other settings, keep them in `.env` so the runner started at logon sees them too.

## 8. Automatic merge and the merge hooks

After the reviews approve a change, the factory classifies its risk (code rules first, then the `riskClassifier` machine unless the rules already say high; the final level is the maximum) and records the `risk-gate` check. Details: [task-lifecycle.md](task-lifecycle.md#risk-classification). Decisions: `brain/decisions/0022` and `0027`.

- **Low risk merges on its own.** When the check passes (low risk, the task branch up to date with the default branch, automatic merge on), the runner merges the task into the product's local default branch with the usual merge commit `Merge: <title>` (no task id since milestone 8; section 15), records the decision with actor `factory`, and finishes the task: `Merged automatically into main as <sha12> (risk low). Nothing was pushed`. A notice says so. It never pushes; publishing stays `apptoria publish`.
- **A bounded medium risk merges on its own too** (milestone 8). A medium change merges like a low one when it is small and clean: both the rules and the classifier say at most medium, the review approved it in the first round with no high or critical finding and no waiver, you accepted no finding, the tests ran and passed on that head, it touches no dependency, sensitive area, or critical path and no file outside copy, styles, UI, assets, and tests (M5), it adds no new page or API route, it has fewer than 400 changed lines outside tests, the branch is up to date, the task is not a new project, and it was not created with `--no-auto-merge`. The note says `(risk medium)`. When a condition fails, the change waits for you and the note names the first one: `Risk medium: <reason>. Not merged automatically: 2 review rounds. Waiting for your review. Branch <branch>`; `apptoria status T-NNNN` shows `Risk gate: action_required: the change is medium risk, 2 review rounds`. `risk: { boundedMediumAutoMerge: false }` in `factory.config.ts` keeps every medium change for you. The full list is in [task-lifecycle.md](task-lifecycle.md#risk-classification).
- **An accepted finding means you approve the merge.** When you accepted a finding with `apptoria accept`, the change never merges on its own, at any level: the note reads `Risk low, not merged automatically: a review finding was accepted without a change` (or names it for a medium change), and `apptoria review` lists the accepted findings with your reasons. The acceptance does not raise the risk.
- **Everything else waits for you** at `human_review` with the reason in the note: `Risk <level>: <reason>[: files]. Waiting for your review. Branch <branch>`, `Risk high: the classifier did not answer (<cause>)`, or `Risk low, not merged automatically: <blocker text>` (for example automatic merge is off for the task). A change whose default branch moved since the review is synced with it first and does not wait for you for that reason alone (section 13). Run `apptoria review T-NNNN`, then `apptoria approve T-NNNN` (merges at any level, prints `Risk: <level>` first) or `apptoria reject T-NNNN --comments "..."`.
- **One merge at a time per product.** The last gate check and the merge run under a lock per product. A task that finds it held waits a minute and tries again; `apptoria approve` answers `Another merge of this product is in progress. Approve again in a minute` (exit 2, nothing changed). A default branch that moved between the gate and the merge sends the task back to `risk` to sync.
- **A refused automatic merge loses nothing.** Modified files in the product's main working tree, a conflict, or a moved branch move the task to `human_review` with `Automatic merge refused (<reason>): <detail>. Nothing was lost: branch <branch> is intact`. It is never retried on its own: fix the cause and `approve` (modified files, moved branch), or `reject --comments` (a conflict).
- **Switches.** Automatic merge is on for a task only when all four agree:
  - the factory config: `risk: { autoMerge: false }` in `factory.config.ts` turns it off;
  - the session: `APPTORIA_AUTO_MERGE=off` (or `0`, `false`) in `.env` or the environment turns it off; it cannot turn it on against the config. Set it before `runner start`, since the runner reads it at start;
  - the product: `"risk": { "autoMerge": false }` in the product's `brain/factory.json` (read at the task's base commit);
  - the task: `corepack pnpm apptoria task "..." --repo <path> --no-auto-merge`.

  Turning it off while a task is at `automerge` sends that task to `human_review`. `apptoria doctor` prints `Automatic merge: on` or which switch turned it off; `apptoria config` shows the whole `risk` block (`autoMerge`, `installHook`, `skipModelWhenRulesHigh`, `maxPatchChars`, `mediumLines`, `mediumFiles`, `boundedMediumAutoMerge`). The product's `brain/factory.json` can also list critical paths (`"risk": { "critical": ["src/pricing/**"] }`) that are always high risk.
- **Cost.** One classifier run per approved head, normally a few cents to about $0.30 for a large change, never more than its machine cap ($0.75); none when the rules already say high. `apptoria cost --by machine` shows it as `riskClassifier`. At the daily cap the task waits at `risk` until midnight; you can approve it by hand meanwhile.

### Merge hooks

Each product repo gets two hooks, so a hand merge cannot slip a change past the gate:

- `pre-merge-commit` refuses `git merge` into the default branch when it brings in a `factory/` task branch that has neither a passing check nor your approval of that exact head. It prints the task, its risk and rule reasons, and what to run: `apptoria review`, `apptoria approve` (the factory then merges it for you), and `git merge --abort`. `git commit` after the refusal, or `git merge --no-verify`, overrides it on your own authority; the message says so.
- `post-merge` warns after a fast-forward of an uncleared task branch (git runs no hook before a fast-forward), shows `git reset --hard ORIG_HEAD` to undo it and `apptoria approve T-NNNN` to keep it and record your approval, and adds a notice to `notices.jsonl`.
- Any other merge (your own branches, merges into other branches) is silent.

Where and when: the files go into the product's `<git common dir>/hooks` (normally `<product>/.git/hooks`), so they cover every worktree of the product. The factory installs them the first time a task of the product gets a worktree, unless `risk.installHook: false`. They hold no state: each calls `apptoria gate`, which reads the factory's own records (it loads no `.env`, no engine, and no config, takes no lock, and calls no model). Git 2.29 or later is needed; `apptoria doctor` checks it.

```powershell
corepack pnpm apptoria hooks status               # one line per product: installed, out of date, not installed, or why not
corepack pnpm apptoria hooks install demo-app     # install or update one product (or --all); exit 2 if one could not be protected
corepack pnpm apptoria hooks install demo-app --print   # write nothing: show the scripts and the line for the product's own hook
corepack pnpm apptoria hooks remove demo-app      # delete only the factory's own hook files (or --all)
```

- **A product with its own hooks.** When the product sets `core.hooksPath` (husky, lefthook, and similar) or already has a `pre-merge-commit` or `post-merge` hook of its own, the factory installs nothing and reports it (`hooks status`, `doctor`, and a notice on the first task). `hooks install <project> --print` shows the one line to add to the product's own hook.
- **After a restore or a move.** The hook script holds the paths of the factory's CLI, node, and data folder. When the factory folder or the data folder moved, or another data folder installed last (the dry runs of the examples do that), `hooks status` shows `installed, out of date`; `hooks install --all`, or the next task of the product, rewrites them.
- **When the factory is missing.** If the factory's CLI entry is not found (the factory folder was deleted or moved), the hook prints a warning and lets the merge through, so a product never becomes unusable. If the factory is there but the gate cannot answer (an error, an unreadable database), the hook refuses the merge and shows `git merge --no-verify` as the override.
- **What they do not cover:** fast-forwards are only warned about; `git commit` after a refused merge, `--no-verify`, `--squash`, `rebase`, `cherry-pick`, `reset`, and `branch -f` are not checked. They guard against a slip, not against you; agents cannot merge at all.

## 9. Starting a new product

`apptoria new` starts a product repo from a stack profile's template brain. It calls no model, needs no key, uses no network, and installs nothing.

```powershell
corepack pnpm apptoria new --list-stacks                  # id, title, and summary of each profile (phase 1: web)
corepack pnpm apptoria new notes-app --stack web --name "Notes" --lang es
corepack pnpm apptoria new notes-app --dir ..\testing-ground\notes-app
```

- **Where.** By default `<APPTORIA_HOME>/projects/<project>` (`.apptoria\projects\<project>`, decision 0015). That folder is inside the factory's git repository but ignored by it, which is allowed: an ignored nested repository is never part of the outer one. A folder inside a git repository that does not ignore it is refused, as is a folder that exists and is not empty. With `--dir <path>` the repo goes there on your word; when that path is outside the factory folder, the command first prints `Note: <path> is outside the factory folder (<root>).`
- **What.** `git init -b main`, the files of `brain/templates/<profile>/files/` rendered with the project id, name, language, date, and the Operator, and one commit `Start <name>` with the factory's identity and hooks off. Then the product is registered and its merge hooks are installed. A failure after the commit removes the folder it created. No application code is written; the first task builds the app.
- **The web profile** (`brain/stacks/web.md`): Next.js with the App Router, TypeScript strict, Postgres, Tailwind (decision 0004, still proposed), npm, the scripts `lint`, `typecheck`, `test`, `dev`, `build`, and data access behind one module with an in-memory implementation for tests. The template brain has `product.md` to fill, `architecture.md`, `conventions.md`, `security.md` (project additions only), `ui.md`, `glossary.md`, `factory.json` (UI screenshots on `npm run dev`, no `verify` block, so verification is discovered from `package.json` once the first task creates it), and `decisions/0001-stack.md`.
- **Next.** The command prints the path, the profile, and the first task to run, with the profile's example text: `corepack pnpm apptoria task "a home page that lists the main things a user keeps, with tests" --repo <path> --kind new_project`. A `new_project` plan always waits for your approval.

## 10. The intake channel

Requests can come from somewhere other than your terminal through the `IntakeChannel` port (phase 2: GitHub issues and Sentry). In phase 1 the list of channels is empty, so nothing polls and nothing arrives; `apptoria task` stays the only way in.

- **Created once.** Each item carries its source and an external id (the issue or event id). The intake ledger remembers which task an item became, so the same item never creates a second task.
- **No more rights.** An item never creates a product (an unknown project is refused), its text is data for the normalizer, its link stays internal, and the plan approval rules and the risk gate apply as for a task you typed. An item from Sentry defaults to kind `bugfix`.
- **Cursors.** When channels exist, the runner polls each one once a minute, 20 items at a time, and keeps each channel's cursor in the database (`IntakeCursors`, key `intake_cursor:<source>`). Messages back to the origin (a comment on the issue) are built by code from a fixed table and pass the leak filter first.

## 11. Learning: the brain writer and failures

After every merge, the `learning` step records what the task settled and what failed (details: [task-lifecycle.md](task-lifecycle.md#the-learning-step); decision 0023). Project lessons and glossary terms apply on their own; decisions, conventions, anything that supersedes an entry, and factory-wide lessons wait for you. The end of a task tells you, for example `T-0042 is done: Merged; 1 decision waits for your approval: apptoria brain show T-0042`, followed by the commands with your prefix. `apptoria status` lists such tasks under `Brain entries waiting for you`, and `apptoria task` says when the product has entries waiting, because a new task does not see them until you approve.

```powershell
corepack pnpm apptoria brain list                  # entries waiting for you, by product and task (--all, --json, --rebuild)
corepack pnpm apptoria brain show T-0042           # the outcome, each entry with its evidence, and the file as it would be written
corepack pnpm apptoria brain approve T-0042        # apply every waiting entry (or name them: E1 E2); prints the paths and "Nothing was pushed."
corepack pnpm apptoria brain apply T-0042          # only the lessons and terms a switch or a refusal held back
corepack pnpm apptoria brain reject T-0042 E2 --comments "Too general"   # no git
corepack pnpm apptoria brain revert T-0042         # undo applied entries with a new commit
corepack pnpm apptoria brain learn T-0042          # run the step again after it failed or was skipped (--add-budget <usd>)
corepack pnpm apptoria failures                    # defects by signature, then counts per class (--class all, --report)
```

- **What a brain change is.** One commit `Record project notes` that touches only `brain/` of the product, on the short-lived branch `factory/brain/T-NNNN` made from the default branch tip, checked by the `brain-gate`, and merged with `Merge project notes` (the task id stays in the audit log). Nothing is pushed. The brain gate refuses any path outside `brain/`, and `brain/security.md` and `brain/factory.json` are never changed by the factory. A refusal (modified files in the main working tree, a conflict with a hand edit, another brain change of the product in progress) changes nothing; the entries keep waiting and the command exits 2 with what to do.
- **Revert.** `brain revert` never deletes a file: an added lesson gets `Status: retired`, an added decision gets `Status: withdrawn (T-NNNN reverted)`, a status line it rewrote is restored, and an appended glossary or convention line is removed, in one commit `Withdraw project notes` merged as `Merge withdrawn project notes`. An entry whose file changed since it was applied is left as it is, and the command prints the git commands to look and undo it by hand (exit 2). `brain show` also says when an applied file changed since.
- **Factory-wide lessons.** A lesson that would apply to every product always waits for your approval and is not a git change: `brain approve` writes it to `<APPTORIA_HOME>/learned/brain/lessons/`, which every task of this data folder reads as part of the factory brain. `brain revert` moves it to `<APPTORIA_HOME>/learned/removed/`. The tracked `brain/` of the factory folder is never written; `apptoria brain promote brain/lessons/<name>.md` prints the lesson and the two commands to copy it there on a branch for a normal pull request, and writes nothing. `apptoria doctor` counts the files in the learned folder, and `apptoria backup` includes it.
- **Failures.** Every failure is recorded with a class set by code. `apptoria failures` shows defects (the factory's own bugs, for example a tool the engine refused) grouped by signature with the rule, the count, the tasks, the step, the machine, and the refused tools; `--class all` shows every class.
- **Factory defects (milestone 8).** The class `factory_defect` (rule F1) marks a failure caused by the factory, not by an agent or the product, recognized by code: a step that failed although its agent had produced a valid result (`kept_result_rejected`), a tool refusal that the current tool rules allow (`refusal_now_allowed`, checked again each time the record is read, so a rule loosened later reclassifies old refusals), a screenshot capture that could not run (`capture_failed`), a step cut by the task budget while it ran (`budget_cut`: its reserve was too small), and a plan rejected for a path rule (`plan_path_rule`). `apptoria failures` prints `Factory defects: N records, $X.XX` first and groups by class with factory defects first (`--class factory_defect` shows only them). The learning step never writes a product lesson from a factory defect. A refused call is kept in its record scrubbed: the worktree becomes `<worktree>`, every other absolute path `/outside`, and secret values `***`. `--report` writes `<APPTORIA_HOME>/reports/defects-<date>.md` to give to a factory task or an issue; nothing is sent anywhere. The first record of a new defect sends one notice, and `apptoria status` shows `defects: N new` in its header for a week.
- **Switches.** `learning.enabled: false` in the factory config, `APPTORIA_LEARNING=off` in the environment, or `"learning": { "enabled": false }` in the product's `brain/factory.json` turn the step off (the task ends `Merged; learning is off`). Applying on its own also needs `learning.autoApply` (config and product) and every automatic merge switch of section 8; when one is off, lessons wait for `brain apply`. `apptoria doctor` prints `Learning: on` and `Brain changes applied automatically: lessons and glossary terms`, or which switch turned them off; `apptoria config` shows the `learning` block and the brain writer's provider and model.
- **Cost.** The brain writer runs only when the task has something to learn from (an answered question, a second review round, your comments, or a guidance failure), under its own cap ($0.50) and the task budget. A copy change with no question costs nothing more. `apptoria cost --by machine` shows it as `brainWriter`.

## 12. Local previews

A task gets previews by the size of its plan (mode `auto`, the default for every task kind since milestone 8, decision 0029): when the task changes UI, a preview after every second part of the plan and after the last part, so a plan of one or two parts gets one preview at the end and a plan of three parts gets two. A task with no UI gets none. A preview is the app at that part's verified commit, served on `localhost` by the background runner, with a "what to test" note (details: [previews.md](previews.md); decision 0025, proposed). The browser never opens on its own. `--previews <mode>` chooses another mode for one task, `preview.mode` in a product's `brain/factory.json` sets the product's default, and `previews.defaultMode` in `factory.config.ts` sets the factory's (`by_kind` keeps the old rule: `per_milestone` for `new_project`, `off` otherwise). `apptoria status T-NNNN` and `apptoria plan T-NNNN --show` print what the plan implies, for example `previews: after part 2 and at the end`.

```powershell
corepack pnpm apptoria preview                            # every preview, by task: Previews: 2 running of 3
corepack pnpm apptoria preview T-0042                     # its previews, URLs, the note's path, and the feedback
corepack pnpm apptoria preview T-0042 --open P2           # open it (a stopped one starts again first); --no-browser prints the URL
corepack pnpm apptoria preview T-0042 --stop              # stop every running preview of the task (or name one: --stop P2)
corepack pnpm apptoria preview T-0042 --now               # a preview of the newest verified commit, in any mode
corepack pnpm apptoria preview T-0042 --feedback "Orders need a delivery date" --on P2
corepack pnpm apptoria task "<text>" --repo <path> --previews on_demand   # auto, off, per_milestone, every_n_tasks --every <n>, daily, on_demand
```

- **Only the background runner serves previews.** Preview servers are its child processes. A task run with `--foreground` while no runner runs records its previews and their notes; they start when `runner start` runs (`apptoria preview` shows `waiting for the runner`). The ready notice with the URL comes from the runner: `apptoria runner logs --notices`.
- **Stopping the runner stops them all**, and nothing restarts on its own: after `runner stop`, `runner restart`, or a reboot, each preview shows `stopped (runner_stopped)` and `apptoria preview T-NNNN --open Pn` starts it again in seconds (the worktree and its dependencies are kept). `runner stop` prints `N previews stopped with the runner.` A stop waits for a preview install in progress to finish first.
- **Limits.** At most 3 previews run at once (`previews.maxRunning`); starting a fourth stops the oldest (`evicted`). One preview starts at a time. At most 6 preview worktrees stay on disk (`previews.maxWorktrees`); the oldest stopped one is deleted first and rebuilt on `--open`.
- **Ports.** 4300 to 4399 on `127.0.0.1` only (`previews.portRange`). An app that answers on another address of the PC is stopped (`not_loopback`). `apptoria runner status` prints `Previews: 2 running (ports 4300, 4301)`; `apptoria doctor` prints the range and the first free port, the browser command (`start` on Windows), previews that wait for cleanup, and ports of the range that answer while no runner runs (a runner that was killed may leave its servers; the next `runner start` stops them).
- **Disk.** Each preview has its own worktree under `<APPTORIA_HOME>/worktrees/<tenant>/<project>/T-NNNN-Pn` with its own installed dependencies, and a worktree entry in the product's `.git`. A product whose `package.json` has no dependencies needs no install.
- **Cleanup.** Previews are removed when the task merges or is cancelled, and after 14 days (`previews.maxAgeDays`). The preview of the last increment lives only until the merge; give the task `--no-auto-merge` to keep it until you approve. A merge or cancel while no runner runs removes what it can; the next runner removes the rest.
- **Feedback.** A comment is taken when the next increment is verified: a new analysis round, an updated plan that keeps the built increments, and your approval only when the scope changed. Feedback given after the last increment was verified blocks automatic merge with `feedback_pending`: the task waits at `human_review`, `apptoria review` lists the comments with a `reject --comments-file` command, and `apptoria approve` merges as asked and says the feedback was not used.
- **What runs.** The product's own `preview`, `seed:preview`, and install commands (or those of `brain/factory.json`), with a scrubbed environment (no key, no token, no `APPTORIA_*` variable), in a fresh worktree without the product's `.env` files, after the code checks for secret files and secret values. There is no model security review before a preview in phase 1; the security reviewer still reviews the whole change before any merge.
- **Switches.** `previews.enabled: false` in the factory config, or `APPTORIA_PREVIEWS=off` for one session, turns previews off whatever the mode of the task: nothing is recorded or started (previews that run keep running until the runner stops). `apptoria config` shows the `previews` block and the provider and model of `previewNote`; `apptoria cost --by machine` shows the notes as `previewNote` (well under $0.10 each).

## 13. File turns and syncing

Two tasks of the same product that change the same file used to collide: the second one found the default branch moved and waited for you, sometimes with a merge conflict. From milestone 7 they take turns, and a change whose default branch moved is synced with it before it merges (details: [task-lifecycle.md](task-lifecycle.md#file-turns) and [task-lifecycle.md](task-lifecycle.md#syncing-at-merge-time); decision 0026, proposed; walkthrough: [the turns walkthrough](../examples/fake-run/README.md#turns-two-tasks-on-one-file-take-turns-a-skipped-turn-is-synced-and-two-dependency-changes-both-land)).

```powershell
corepack pnpm apptoria turn                     # the line of each product with a waiting task, and who holds the files
corepack pnpm apptoria turn T-0043              # its place in line, who it waits for and for which files, its expected files
corepack pnpm apptoria turn T-0043 --skip       # start it now, before its turn (only you can); --foreground runs it here
corepack pnpm apptoria turn --json              # the claim rows and what blocks each one
```

### Turns

- **How a task waits.** After its plan is approved and before it builds, code compares the files the plan expects to change (`affectedFiles`) with those of the other active tasks of the product: exact paths from the repository root, without regard to letter case, a folder only when the plan names one. No overlap: it builds at once, in parallel. Overlap: it waits in `awaiting_turn`, first come first served, with no lease, no slot, and no spend. `apptoria status` lists it under `Waiting for a turn (N)`: `T-0043  shop  behind T-0041 (reviewing)  src/cart.ts  since 10:14`. `apptoria status T-0043` adds its expected files and a `Turn:` line with its place in line.
- **When its turn comes.** When the task ahead merges or is cancelled, the waiting task starts on its own (`Its turn came: T-0041 merged. It starts from the default branch at a1b2c3d.`) from the updated default branch, with the same plan and a note for the builder of what changed in its files. When the files the plan names changed on the default branch meanwhile, the supervisor first refreshes the plan in one short call (milestone 8): it may update the expected files, the screenshots, the increment descriptions, and the routes of screenshot criteria, never the scope, the criteria, or the increments, and it asks you nothing. A refresh that would change the scope, or fails, is dropped with a warning event and the task builds from the plan as it was; `01-spec/refresh/v<N>/refresh.json` records what happened. It is planned again only when code finds the plan no longer valid (a file it meant to change is gone, a file it meant to create exists, a folder it named was emptied), once; a second time it is blocked for you. `apptoria cancel` of the task ahead prints `T-0043 starts: its turn came.` A task created with `--foreground` while no runner runs is told `Continue: apptoria resume T-0043`.
- **A task ahead that waits for you holds its files.** A task at `human_review` or `blocked` keeps its files until you decide, so the tasks behind it keep waiting. `apptoria status` marks it in `Waiting for you` with `[2 tasks wait for its files]`, and after 24 hours (`turns.staleNoticeHours`) a notice a day says `T-0043 has waited 26 h behind T-0041, which waits for you (human_review). Decide: apptoria review T-0041. Or skip the turn: apptoria turn T-0043 --skip`. Decide on the task ahead (approve, reject, or cancel it), or skip the turn.
- **Skipping a turn.** `apptoria turn T-0043 --skip` starts the waiting task now from the current default branch; it keeps its files, so tasks behind it now wait for it too. The collision with the task that was ahead is settled when the second of the two merges (the sync below; with common files that means one builder round and a short review). Only you can skip: no agent, handler, or timer does. A task that does not wait is refused with exit code 2 (`T-0043 does not wait for a turn (state building).`, or `T-0043 is done.`), and `apptoria resume` of a waiting task refuses with the skip command (it only finishes a move a crash left half done).
- **Brain changes never wait.** A plan entry under `brain/` holds nothing, and a brain change is not a task.

### Shared files

Some files are changed by almost every task and are combined by rule instead of taking turns: they do not count in the comparison and they are combined at merge time. Each product has a short list, with defaults by stack profile. For `web`, and for a product without a `stack` key: `package.json` (rule `package_json`), the lockfiles `pnpm-lock.yaml`, `package-lock.json`, `yarn.lock` (rule `lockfile`), and, from milestone 8, `PREVIEW.md` (rule `markdown_sections`). A `package.json` in a subfolder is shared only when the product lists it.

To add one, for example an index file that every feature adds a line to, list it in the product's `brain/factory.json` and commit it (agents cannot write that file):

```json
{
  "stack": "web",
  "files": {
    "shared": [{ "path": "src/routes/index.ts", "rule": "append_lines" }],
    "regenerate": "npm install --no-audit --no-fund"
  }
}
```

- `package_json`: combined when each side only added keys to `dependencies`, `devDependencies`, `optionalDependencies`, `peerDependencies`, or `scripts`. The same key added with different values, the same package in two sections, or any other edit (a version bump, a removed key) goes to the builder with the reason.
- `lockfile`: never merged. The version of the default branch is taken, then the product's package manager regenerates it from the combined `package.json` (`npm install`, `pnpm install --no-frozen-lockfile`, `yarn install`, or `bun install`, by the lockfile on the default branch), committed by code. `files.regenerate` replaces the command, for a product with its own install script or a registry mirror.
- `append_lines`: combined when each side only added lines.
- `markdown_sections`: combined as the union of the sections by heading. A section only one side added or changed is taken from that side; a section both sides only added lines to gets both sets of lines; a section one side removed and the other left alone is removed. Two different rewrites of one section, a removal against a change, or a heading that appears twice go to the builder.
- **`PREVIEW.md` in a product made before milestone 8.** Products made from the web template now list `PREVIEW.md` in `brain/factory.json`, and the `web` defaults include it, so preview tasks that each add their test users or steps to `PREVIEW.md` no longer wait for each other or meet a conflict there. A product whose `brain/factory.json` sets `files.sharedDefaults: false` does not get it from the defaults: add `{ "path": "PREVIEW.md", "rule": "markdown_sections" }` to `files.shared` and commit the file yourself (agents cannot write it). Check with `apptoria doctor`, which lists `PREVIEW.md` in the `Shared files (<project>):` line.
- `files.sharedDefaults: false` drops the profile's defaults; an entry for a default path replaces its rule. The tests always run again after a combine, and a failure goes to the builder.
- `apptoria doctor` prints one `Shared files (<project>):` line per product: the files in use, the stack key, and a warning for a listed file that does not exist on the default branch or a `brain/factory.json` that cannot be read.

### Syncing at merge time

- **What happens.** When the default branch moved after a change was reviewed, the factory merges the default branch into the task branch (never a rebase; the default branch itself is untouched until the merge), runs the tests again, classifies the synced head, and records a `risk-gate` check for it. No file in common, or only shared files that combined: no reviewer runs again and the approval carries to the new head; a low-risk change then merges on its own. Files in common or a conflict: back to the builder to integrate, and the reviewers look only at the files that changed since the head they approved. A default branch that moved only in `brain/` (not `brain/factory.json`) counts as no change: no sync, no new tests.
- **Your approval is carried over a sync.** `apptoria approve T-NNNN` on a change whose default branch moved prints `The default branch moved since this change was reviewed (2 commits by T-0041).`, `Syncing first. It merges under your approval when the tests pass and the risk is not higher; otherwise it comes back to you.`, and `Follow: corepack pnpm apptoria status T-NNNN`; the outcome is `syncing` (exit 0) and the run continues in the runner or the terminal. It merges under your approval only when the sync needed no builder, the tests passed, and the risk of the synced head is not higher than the one you approved; `status T-NNNN` shows `Approved by <you> at 10:31; merges after the sync` meanwhile. The record names both heads: `Decision: approved by operator, risk medium at ..., approved at <head you approved> and carried over the sync, merged into main as ...`. If the builder had to integrate, a notice says `Your approval of T-NNNN was for the change before it was integrated. It comes back to you after the review.`; if the risk rose, the note says so. Either way it waits at `human_review` again.
- **What you see.** `apptoria status T-NNNN` prints one line per sync, `Sync 1 (round 2): shared files combined (package-lock.json regenerated, package.json: added dependencies: zod), tests passed, approval carried` or `Sync 1 (round 2): needs the builder (merge_conflict): src/cart.ts; integrated, reviewed again`, and `Syncs: 1 of at most 3`. `apptoria review T-NNNN` repeats the sync lines and says how much a scoped round covered: `Review round 3 covered 2 of 7 files: the ones that changed since round 1`. The run folder keeps `06-risk/sync/round-<R>/sync.json` per sync and every gate check in `06-risk/risk-gates.jsonl`.
- **Limits.** At most 3 syncs per task (`sync.maxPerTask`); after that the task waits at `human_review` with `... (synced 3 times already)`, and your `approve` syncs once more. An integration round has the usual round limit, CI attempts, task budget, and daily cap. A sync with no builder costs the verification time and one classifier call; an integration costs a builder run, two (or four) reviewers on the changed files, and the approver.
- **Merges one at a time.** Section 8: the last check and the merge run under the product's merge lock; brain merges take it too.

### Switches

- Turns: `turns: { enabled: false }` in `factory.config.ts`, `APPTORIA_TURNS=off` (or `0`, `false`) for a session, or `"files": { "turns": false }` in a product's `brain/factory.json`. Off, every approved plan builds at once; tasks that already wait are moved on by the runner's next tick.
- Sync: `sync: { enabled: false }`, `APPTORIA_SYNC=off`, or `"files": { "sync": false }`. Off, a change whose default branch moved waits for your `approve` as before milestone 7 (`base_moved`), and `approve` merges it as it is.
- Set the environment switches before `runner start`, since the runner reads them at start. `apptoria doctor` prints `Turns: on` and `Sync: on` or which switch turned them off; `apptoria config` shows the `turns` block (`enabled`, `maxEntries` 200, `noteMaxChars` 12000, `noteMaxFileChars` 3000, `maxReplans` 1, `staleNoticeHours` 24) and the `sync` block (`enabled`, `maxPerTask` 3, `lockWaitMs` 60000, `installTimeoutMs` 600000).

## 14. Reviews: accepting findings, Operator decisions, and screenshots

Milestone 8 gives you a way to close a review finding you do not want fixed, and makes the reviewers and the approver respect what you decided (details: [task-lifecycle.md](task-lifecycle.md#accepting-findings)).

```powershell
corepack pnpm apptoria accept T-0042                                        # list the findings of the latest round, and which are accepted
corepack pnpm apptoria accept T-0042 F-UX-2 F-CODE-1 --reason "Fine for an internal tool"
corepack pnpm apptoria accept T-0042 F-UX-2 --reason-file notes/why.txt --foreground
```

- **What it does.** `accept` works while a task is `blocked` or waits at `human_review`, and calls no model. Each accepted finding is recorded with your reason, your name, and the date in `05-approve/operator-accepted.json`, and stays closed for the rest of the task: the approver cannot ask for it again, and a fix round never sends it to the builder. When every change the current verdict asked for is accepted, a blocked task moves on at once (the round's reviews are reused and the verdict becomes an approval); otherwise `accept` prints what is still open and `resume` sends the rest to the builder. At `human_review`, `accept` only records; approve or send back as before.
- **What it refuses.** An id that is not in the latest round, and a critical security finding: exit 2, nothing written. For a critical security finding, fix the code or use `apptoria reject T-NNNN --comments "..."`. Exit codes: 0 recorded or listed, 2 refused.
- **Where you see it.** `apptoria status T-NNNN` and `apptoria review T-NNNN` print `Accepted by you (N):` with each finding, its round, and your reason. A blocked task with `review rounds without approval` or `No commit since` in its note gets an `accept` hint.
- **Your instructions reach the reviewers.** `apptoria resume T-NNNN --instructions "..."` is recorded in `operator-instructions.jsonl` with its date. The reviewers and the approver get every instruction as an Operator decision and raise no finding that only disagrees with one. A fix round whose every change you answered with an instruction (given after that verdict) or accepted passes without a commit, and its CI report says `noChange: true`. The builder of a fix round also sees the low and info findings it was not asked to fix, as notes.
- **Screenshots follow the plan.** The plan lists the routes to capture (`captures`, at most 8 images a round, `desktop`, `mobile`, or `both`). A screenshot criterion must name one of those routes, or the plan goes back to the supervisor. A page that returns an error status or times out is reported to the reviewers as not captured instead of being shown as an image. The capture server starts on a free port given in `PORT`, outside the preview range 4300 to 4399, so a running preview or dev server is never captured by mistake; a start command that ignores `PORT` is captured at the product's own URL with a note in `capture.json`.
- **Route folders in a plan.** A plan may name Next.js route folders such as `app/orders/[id]/page.tsx`, `[...slug]`, or `[[...slug]]`; they are literal paths, not patterns.

## 15. No factory traces in the product

Since milestone 8 the product's history and files carry nothing that names the task or the factory. The task id stays in the run folder and the audit log.

- **Commit messages.** The builder is told to write Conventional Commits with no trailers and no task id (`feat: add order list`). After every build or fix unit, before the tests run, code reads each new commit of the unit on the task branch. A line that is an agent trailer (`Co-Authored-By`, `Generated with`, `Claude-Session`), names a task id or the factory, or is caught by the client leak filter is removed; a subject keeps its words when only a task id made it fail (`feat(T-0042): add login` becomes `feat: add login`), and a message left empty becomes the increment's title. The commits are recreated in order with `git commit-tree`, with the same trees and dates, and the task branch moves to the new head; the run folder gets a `commit.cleaned` event with the count. Only commits made in the current unit on the task's own local branch are reworded: never the default branch, never commits made before the unit started, and never a commit another branch, tag, or delivery ref holds. When the worktree is not clean, or a merge commit is among the commits to reword, nothing is rewritten and the commit check fails with the lines found, for the builder to fix.
- **Merge messages.** The factory's merges into the default branch say `Merge: <title>` (or `Merge changes` when the title itself names a task or the factory), a sync merge on a task branch says `Merge main at <sha12>`, the lockfile commit after a sync says `chore: regenerate the lockfile after the sync`, and brain changes say `Record project notes` and `Merge project notes`.
- **The commit author.** Every commit the factory and the builder make in a product (builder sessions, merges, sync commits, reworded commits, brain changes) is signed by one neutral author, passed to git as `GIT_AUTHOR_*` and `GIT_COMMITTER_*`. The factory never writes git config in the product for it. The first match wins:
  1. `"commitAuthor": { "name": "...", "email": "..." }` in the product's `brain/factory.json` (read at the default branch tip);
  2. `product: { commitAuthor: { name, email } }` in the factory config;
  3. the product repo's own git identity (`user.name` and `user.email` as git reads them there), unless it names the factory;
  4. `Developer <dev@localhost>`.

  `apptoria doctor` prints `Commit author (<project>): <name> <email> (<where it comes from>)` for each product. When the author is the repo's own identity (the default), your commits and the builder's look the same, so the builder's tripwire tells them apart by the reflog: the builder's git runs with its own reflog action, and a move of the default branch made with it stops the task. A commit you make on the default branch during a build passes with a notice, as before. A product whose default branch has no reflog falls back to the identity, and then any plain commit with that identity during a build stops the task; set `product.commitAuthor` to an identity you do not use yourself to avoid that.
- **Task ids and the factory name in product files.** After every unit, code scans the lines the unit added (not the whole repo), in every file except `brain/`, for a task id (`T-` and three or more digits) and the factory's name. The word "factory" alone is allowed in files: factory functions are common code. Any hit fails the unit's `traces` check with a list (`file:line: "T-0042"`) that goes back to the builder as its next attempt's instruction. No reviewer runs for it, and it costs no review round. The builder and reviewer prompts state the rule.
- **The brain stays in the factory.** `apptoria publish` delivers the product without `brain/` (section 6). The builder and the reviewers search only the product's own notes (`brain_search` returns `project` layer entries to them); they still read the factory's security rules. The supervisor and the brain writer search both layers.
