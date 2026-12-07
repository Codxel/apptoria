# Operations

How to run the factory day to day on the Operator's machine (phase 1): the background runner, logs, updating, spend, backup and restore, publishing, and autostart. Commands are written as `corepack pnpm factory ...`, run from the factory folder; the CLI prints its own hints the way it was started. Design: [design/milestone-3.md](design/milestone-3.md). Decisions: `brain/decisions/0019` to `0021`.

Everything below writes inside `APPTORIA_HOME` (default `.apptoria` in the factory folder), except three things the Operator asks for by name: a merge into a product repo (`factory approve`), a copy of each backup to `APPTORIA_BACKUP_DIR`, and a push to a remote (`factory publish`).

## 1. The background runner

The runner is one local process that picks up tasks handed to it and runs up to `limits.maxConcurrentTasks` (3) at once, each in its own worker process and worktree. It keeps running when the terminal closes.

```powershell
corepack pnpm factory runner start      # starts it in the background; prints its pid and log file
corepack pnpm factory runner status     # pid, slots in use, running tasks, the queue, today's spend; exit 4 if not running
corepack pnpm factory runner stop       # finishes the steps in flight, then stops (waits up to 600 seconds)
corepack pnpm factory runner stop --now # stops at once; the steps in flight run again later
corepack pnpm factory runner restart    # stop, then start (after an update)
```

- **Who runs a task.** When a runner is running, `task`, `resume`, `answer`, `plan --approve`, `approve`, and `reject` hand the run to it and return at once (`T-NNNN is queued for the runner (N of 3 slots in use)`). With no runner they run in the terminal, as before. `--foreground` keeps a run in the terminal; `task --queue` queues it even with no runner (start one later). A foreground run also takes a slot, so the runner starts fewer tasks meanwhile.
- **Human waits stay with you.** Questions (`awaiting_answers`), plan approval (`plan_review`), and the final decision (`risk`) take no slot and are never answered by the runner. `factory status` lists them under `Waiting for you (N)` with the next command for each. After you answer, the task goes back to the runner.
- **Tasks from before milestone 3** (and any run you interrupt in the terminal) are `manual`: the runner never picks them up. `factory resume T-NNNN` hands one to it.
- **Leases.** Every run, in the runner or in a terminal, holds a lease in the database and heartbeats it every 20 seconds. A lease that stops heartbeating for 90 seconds is reaped and the task runs again from its last completed step. A task whose worker crashes twice in a row (`runner.maxAbandons`, default 2) is blocked with the log line instead of retried again; the first retry waits a minute.
- **Restart and reboot.** Task state lives in SQLite and every step is re-entrant, so after `runner stop --now`, a crash, or a reboot, `runner start` continues each task from its last completed step. Nothing else is needed.
- **Cancel.** `factory cancel T-NNNN` stops a running task first (up to 30 seconds), then cancels it as before.
- **Settings.** `limits.maxConcurrentTasks` sets the slots (`runner start --slots <n>` overrides it for one runner). `runner.pollMs`, `runner.leaseSeconds`, `runner.maxAbandons`, and `runner.crashRetrySeconds` in `factory.config.ts` are optional.

Do not pipe the output of `runner start` (for example into `Tee-Object`): on Windows the runner inherits the pipe, so the command waits until the runner stops. Redirecting to a file, or no redirection, is fine.

If the background runner does not survive closing the terminal on your machine, run it in its own window instead, and minimize the window: `corepack pnpm factory runner start --foreground`.

## 2. Logs and notices

All runner files live in `<APPTORIA_HOME>/runner/`:

| File | What it holds |
|---|---|
| `runner.json` | The live runner: pid, host, build, start time |
| `runner.log` | The runner's own log: claims, leases, housekeeping, errors |
| `notices.jsonl` | One JSON line per notice: a task waiting for you, blocked, done, or deferred, and warnings |
| `tasks/T-NNNN.log` | One log per task run by the runner |

```powershell
corepack pnpm factory runner logs                       # last 40 lines of runner.log
corepack pnpm factory runner logs --task T-0003         # one task's log
corepack pnpm factory runner logs --notices --lines 20  # the latest notices
corepack pnpm factory runner logs --follow              # keep printing new lines (Ctrl+C to stop)
```

Logs never contain a key or a token: known secret shapes are scrubbed before a line is written. The runner rotates `runner.log` over 5 MB (three old copies) once an hour and deletes the logs of finished tasks after 30 days. The audit log of each task stays in `<APPTORIA_HOME>/runs/T-NNNN/` (see [task-lifecycle.md](task-lifecycle.md#audit-log)).

Other housekeeping the runner does on its own: a reminder notice for a task that waits on answers longer than `limits.answerReminderDays` (7), and `blocked` after `limits.answerBlockDays` (14); and the daily backup (section 5).

When something fails, send the output of `corepack pnpm factory runner status`, `corepack pnpm factory runner logs --lines 80`, and `corepack pnpm factory status T-NNNN`. None of them contains a key or a token.

## 3. Updating the factory

```powershell
corepack pnpm factory runner stop
git pull
corepack pnpm install
corepack pnpm build
corepack pnpm factory runner start
corepack pnpm factory doctor
```

A runner started before an update keeps running the old build; `factory status` and `runner status` print `The runner is running an older build. Restart it: ... runner restart`. Database migrations are additive: an older build keeps working against a newer schema it understands, and a database newer than the build stops the build with a clear error instead of corrupting data.

## 4. Spend

- **Per task:** `--budget <usd>` on `factory task` (default `limits.taskBudgetUsd`, $10). A task that runs out is blocked; `corepack pnpm factory resume T-NNNN --add-budget 3` raises its budget by $3 and continues it.
- **Per day, all tasks together:** `limits.dailyBudgetUsd` in `factory.config.ts` ($30). `APPTORIA_DAILY_BUDGET_USD` overrides it; `0` or `off` disables it. At the cap a task is not blocked: it waits until local midnight with the note `Daily spend cap reached`, and the runner continues it then by itself (a terminal run prints the reason; resume it after midnight or raise the cap). The runner starts no new task while over the cap.
- **It is a soft cap.** Steps already running when the cap is reached finish, so the overshoot is bounded by the per-step caps of the steps in flight (each step's cap is the smallest of the machine's `maxBudgetUsd`, the task's remainder, and the day's remainder). The monthly spend limit on the API key stays the hard stop.
- **Where the money went:**

  ```powershell
  corepack pnpm factory cost                       # today, last 7 days, this month, all time, top tasks
  corepack pnpm factory cost --by task --period week
  corepack pnpm factory cost --by machine --since 2026-12-01 --until 2026-12-07
  corepack pnpm factory cost T-0003                # budget, spend by machine, every step with model, tokens, and cost
  corepack pnpm factory cost --rebuild             # rescan the run folders into the spend ledger
  ```

  The meta files in each run folder are the truth; the spend ledger in the database is rebuilt from them with `--rebuild` (the first runner start does it once). Supervision, `review`, `cost`, `backup`, `publish`, `status`, and `doctor` call no model and cost nothing.

## 5. Backup and restore

`factory backup` writes one folder `<APPTORIA_HOME>/backups/<id>/` with:
- `factory.db`: a consistent snapshot of the database (`VACUUM INTO`, safe while tasks run), checked with `PRAGMA integrity_check`.
- `runs/`: every task's audit log, with a SHA-256 per file in `files.jsonl`.
- `projects/<project>.bundle`: a git bundle of every registered product with all its branches and tags. Uncommitted changes in a product are not included; the manifest says `dirty` so you know.
- `manifest.json`: what is in it, its sizes and hashes, `complete` or `partial`, and any task that was running at the time.

Not included, on purpose: `.env` (recreate it from `.env.example`), worktrees (rebuilt from the branches), the agent settings folder, temp files, browsers, and other backups.

```powershell
corepack pnpm factory backup                 # back up now; copied to APPTORIA_BACKUP_DIR when set
corepack pnpm factory backup --to E:\backups # copy to this folder instead (it must exist)
corepack pnpm factory backup --no-mirror     # local only
corepack pnpm factory backup --list          # local backups with time, status, size, and trigger
corepack pnpm factory backup --verify <id>   # check every file against its hash
```

- **Off-machine copy.** Set `APPTORIA_BACKUP_DIR` in `.env` to an external drive or a synced cloud folder. The folder must exist (the factory does not create drive roots) and must not be inside `APPTORIA_HOME`. If it is missing or the copy fails, the local backup stands and the command exits 2 with a warning.
- **Daily.** The runner takes a backup whenever the newest complete one is older than `backup.intervalHours` (24), so also right after it starts when none is recent. With the runner stopped there is no daily backup; `factory status` shows `Last backup: ...` and warns after 48 hours.
- **Retention.** The newest 7 complete local backups (`backup.keep`) and 30 off-machine (`backup.keepOffMachine`) are kept; the only complete backup is never deleted.
- **Exit codes:** 0 complete, 2 partial or the off-machine copy failed, 1 failed.

**Restore** never writes over the live data:

1. Restore into an empty folder:
   ```powershell
   corepack pnpm factory backup restore <id or path> --into D:\apptoria-restored
   ```
   It checks the hashes, copies `factory.db` and `runs/`, recreates each product as a git repository under `<into>\projects\<project>` (checked out on its default branch), points the products at those folders (`--keep-locations` keeps the original paths instead), and ends any lease or runner left live in the copy.
2. Stop the runner (`corepack pnpm factory runner stop`), point `APPTORIA_HOME` at the restored folder in `.env` (or swap the folders), and recreate `.env` from `.env.example` if it was lost.
3. Check it: `corepack pnpm factory status`, then `corepack pnpm factory doctor`.
4. Continue: `corepack pnpm factory runner start`, or `corepack pnpm factory resume T-NNNN`. A missing worktree is recreated from the task branch on the next run; a task that was running when the backup was taken reruns its current step.

`APPTORIA_HOME` must be on a local disk: SQLite in WAL mode does not work on a network share, and a cloud-synced folder can corrupt a live database. `factory doctor` warns about a network path. A synced folder is fine as the backup target.

## 6. Publishing a product

Nothing goes to GitHub on its own. `factory publish <project>` is the only code path that pushes, only you run it, and the runner, workers, and agents never do.

1. Create an empty repository yourself (private recommended).
2. Check what would be pushed, then push:
   ```powershell
   corepack pnpm factory projects                     # products, locations, remotes, last publication
   corepack pnpm factory publish demo-app --url https://github.com/<you>/<repo>.git --dry-run
   corepack pnpm factory publish demo-app             # shows each branch and asks Push? [y/N]
   ```
   `--url` adds the remote (`origin`, or `--remote <name>`) after you confirm; later publishes need no flag.

What it pushes: the default branch only. `--branch <name>` adds a branch (task branches `factory/*` only when named), `--tags` adds tags. There is no force, no `--all`, and no mirror. Before pushing it refuses: a URL with a password or token in it, the factory's own folder as the product, and any branch whose files include `.apptoria/`, `factory.db`, or a secret file (`.env`, `.env.*` other than examples, key files). A push the remote rejects (for example the remote has commits your branch lacks) exits 2 with what to do; merge by hand and publish again.

**Sign-in.** Without `GITHUB_TOKEN`, git uses your own sign-in (Git Credential Manager on Windows, or the SSH agent for an SSH URL). With `GITHUB_TOKEN` in `.env` and an `https://github.com/` remote, the token goes to that one git process as environment config, never in the URL, a command-line argument, or git config on disk. Use a fine-grained token limited to the product repositories with Contents read and write. Token publishing needs git 2.31 or later; `factory doctor` prints the version. Every attempt is recorded and shown by `factory projects`.

## 7. Autostart at logon

The factory never installs autostart. `corepack pnpm factory runner autostart --print` prints what to do for this machine. On Windows: save the two printed lines (`cd /d "<factory folder>"` and `corepack pnpm factory runner start`) as `apptoria-runner.cmd` in your Startup folder (`Win+R`, `shell:startup`, Enter). Remove the file to turn it off. If you use `APPTORIA_HOME` or other settings, keep them in `.env` so the runner started at logon sees them too.
