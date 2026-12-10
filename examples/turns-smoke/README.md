# Turns smoke: two tasks on one file take turns, a skipped turn is synced, and two dependency changes both land, no API key

This walkthrough checks milestone 7's Done criteria on your own machine with the fake runner: no API key, no network, no cost.

- **Two tasks that touch the same file.** The second one waits for its turn without using a runner slot, starts from the updated default branch after the first one merged, and both reach `main` with no conflict for you to resolve.
- **Two tasks that each add a dependency to `package.json` at the same time.** Both reach `main` with `package.json` combined and the lockfile regenerated. Adding a dependency is medium risk (rule M3), so each needs one `approve` from you; the second `approve` syncs the change with the moved default branch first and merges under your approval.

In between, you skip a turn yourself and see how the change that merges second is integrated by the builder and reviewed again only where it changed.

The test product (`app/`) is a tiny Node.js package with no outside dependency, so nothing is downloaded:

- `docs/guide.md`, the file the guide tasks share.
- `vendor/left` and `vendor/right`, two local packages that the dependency tasks add as `file:` dependencies.
- `tools/lock.js`, which writes `package-lock.json` from `package.json` and copies the local packages into `node_modules`. The product's `brain/factory.json` names it both as the install command of verification and as the command that regenerates the lockfile after a sync (`files.regenerate`), so no package manager runs.
- Two tests: the guide keeps its title and has no conflict marker, and every dependency in `package.json` can be imported.

Three scripts drive the fake engine:

- `script-guide.json`: a task that appends one line with its own id to `docs/guide.md` (its plan names that file). The scripted normalizer gives every such task the title `Add a line to the guide`, whatever you type. The builder waits 25 seconds before it writes, so you have time to look. A second builder step settles the merge conflict of part 4.
- `script-left.json` and `script-right.json`: a task that adds the `left` (or `right`) package to `package.json`, regenerates the lockfile, and names the package in `src/a.txt` (or `src/b.txt`).

Run everything from the factory folder in PowerShell. Factory data goes to `.apptoria\turns-dry` (git-ignored). The test product lives in `..\testing-ground\turns-app`, next to the factory folder; the factory writes there only task branches, merge commits on `main`, worktree entries in its `.git` (the worktrees themselves are under `.apptoria\turns-dry\worktrees`), and two merge hook files in its `.git\hooks`. Nothing is pushed.

Two things to know on Windows:

- Never pipe `runner start` (for example into `Select-String`): the pipe keeps the runner tied to this terminal.
- The runner reads `APPTORIA_FAKE_SCRIPT` when it starts, so set the variable before `runner start` (part 5 changes the script and restarts the runner for that reason).

`corepack pnpm` prints two lines starting with `>` before each command's output; they are left out below. When a command ends with exit code 2 (a refusal), pnpm adds the line ` ELIFECYCLE  Command failed with exit code 2.`; that line is the expected exit code, not a failure of the walkthrough. Times like `16:05` and commit ids like `a1b2c3d` differ on your machine.

## 1. Update and check

```powershell
corepack pnpm apptoria runner stop
git pull
corepack pnpm install
corepack pnpm build
corepack pnpm apptoria doctor
```

Expected, among the other lines:

```
Turns: on (tasks of one product whose plans name the same files take turns; a waiting task uses no slot)
Sync: on (a change whose default branch moved is synced before it merges, at most 3 times per task)
```

and `Ready: a real run can start.` at the end. (`runner stop` prints `The runner is not running.` when none was running.)

These two commands open your real data folder, and a newer build upgrades its database the first time it opens it. After that an older build refuses the data folder (`This database was written by a newer factory build`), so stay on this build or a newer one afterwards. The upgrade only adds tables; the daily backups in `.apptoria\backups` hold the earlier state.

## 2. A test product and the runner

If `..\testing-ground\turns-app` exists from an earlier run, delete it first (see the cleanup at the end). Git needs your name and email configured, as for any commit.

```powershell
$env:APPTORIA_HOME = ".apptoria\turns-dry"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/turns-smoke/script-guide.json"
New-Item -ItemType Directory -Force ..\testing-ground | Out-Null
Copy-Item -Recurse examples\turns-smoke\app ..\testing-ground\turns-app
git -C ..\testing-ground\turns-app init -b main
git -C ..\testing-ground\turns-app add -A
git -C ..\testing-ground\turns-app commit -m "chore: start"
corepack pnpm apptoria runner start
```

On Windows `git add -A` prints `LF will be replaced by CRLF` warnings; they are harmless here. Commands that queue a task or merge one also print `... is queued for the runner` and a `Follow it:` line, left out below. Notices in `runner logs` carry UTC times, `status` shows local time.

Expected: git's usual lines (`Initialized empty Git repository ...`, `[main (root-commit) ...] chore: start` with 14 files), then `Runner started (pid <n>). Log: <factory folder>\.apptoria\turns-dry\runner\runner.log`.

## 3. Two tasks on the same file (first Done criterion)

Create the first task, wait about 10 seconds, and check that it builds:

```powershell
corepack pnpm apptoria task "Add a line to the guide" --repo ..\testing-ground\turns-app --queue
Start-Sleep -Seconds 10
corepack pnpm apptoria status
```

Expected:
- `Created T-0001: Add a line to the guide (chore, en, project turns-app, budget $5)` and `T-0001 is queued for the runner (0 of 3 slots in use)`.
- `status` lists `building (1)` with `T-0001  turns-app  Add a line to the guide  ...  [running]  [plan approved automatically]`. If it still says `analyzing` or `queued`, wait a few seconds and run `status` again. Its builder now waits 25 seconds.

While T-0001 builds, create the second task and look at the line:

```powershell
corepack pnpm apptoria task "Add another line to the guide" --repo ..\testing-ground\turns-app --queue
Start-Sleep -Seconds 5
corepack pnpm apptoria status
corepack pnpm apptoria runner status
corepack pnpm apptoria turn
corepack pnpm apptoria turn T-0002
```

Expected:
- `status` shows the runner with `1 of 3 slots`, then

  ```
  awaiting_turn (1)
    T-0002  turns-app  Add a line to the guide  $0.03 of $10.00  factory/T-0002-add-a-line-to-the-guide  [Waits for its turn behind T-0001: docs/guide.md]
  building (1)
    T-0001  turns-app  Add a line to the guide  $0.03 of $10.00  factory/T-0001-add-a-line-to-the-guide  [running]  [plan approved automatically]

  Waiting for a turn (1)
    T-0002  turns-app  behind T-0001 (building)  docs/guide.md  since 16:05
  ```

  T-0002 has no `[running]` marker: it waits without a slot and spends nothing.
- `runner status` lists only `T-0001  building ... (runner)` and the line `Turns: 1 task waits (turns-app); details: corepack pnpm apptoria turn`.
- `turn` prints

  ```
  turns-app: 1 waiting, 1 holding files
  1  T-0002  waits for T-0001 (building)  docs/guide.md  since 16:05
  T-0001  building  holds 1 file  1 task waits
  ```
- `turn T-0002` prints `T-0002 waits for its turn: place 1 in line for turns-app, since <date> 16:05.`, `Behind: T-0001 (building): docs/guide.md`, `Expected files (1):` with `docs/guide.md`, and `Skip the turn: corepack pnpm apptoria turn T-0002 --skip`. (Do not skip it here.)

Wait about a minute, then check the result:

```powershell
Start-Sleep -Seconds 60
corepack pnpm apptoria status
corepack pnpm apptoria runner logs --notices --lines 10
corepack pnpm apptoria status T-0002
git -C ..\testing-ground\turns-app log --oneline --graph
Get-Content ..\testing-ground\turns-app\docs\guide.md
```

Expected:
- `status` lists `done (2)`: both tasks `[Merged; nothing to record]`, and no `Waiting for` block. If T-0002 still shows `building`, wait 30 seconds and run it again.
- The notices (one JSON line each) include, in this order: `Waits for its turn behind T-0001 (building): docs/guide.md. It uses no slot and spends nothing. ...`, `Merged automatically into main as ... (risk low)` for T-0001, `Its turn came: T-0001 merged. It starts from the default branch at <commit>.` for T-0002, then T-0002's own `Merged automatically into main ...`.
- `status T-0002` shows, after `Branch:`,

  ```
  Expected files (1): docs/guide.md
  Turn: started 16:06 after less than a minute behind T-0001; files released (merged)
  Build start: default branch at <commit>, 1 expected file changed since the plan (note: 01-spec/turn-note.md)
  ```

  T-0002's build started from the default branch with T-0001's line in it, and its builder got a note of that change (`.apptoria\turns-dry\runs\T-0002\01-spec\turn-note.md`). The `after ...` time is the wait.
- The graph shows two merges on `main`, both `Merge: Add a line to the guide`, each with its task commit, one after the other. Merge messages hold no task id; the task ids stay in the audit log.
- The guide ends with `- A line from task 0001` and `- A line from task 0002`. Nobody resolved a conflict. This is the first Done criterion.

## 4. A task that waits behind one that waits for you, and a skipped turn

The third task is created with `--no-auto-merge`, so it stops at `human_review` and keeps its files while it waits for you.

```powershell
corepack pnpm apptoria task "Add a third line to the guide" --repo ..\testing-ground\turns-app --queue --no-auto-merge
Start-Sleep -Seconds 45
corepack pnpm apptoria status
```

Expected: `Created T-0003: ... no automatic merge)`, and after the wait `human_review (1)` with `T-0003 ... [Risk low, not merged automatically: automatic merge is off. ...]`. If it still builds, wait and run `status` again.

```powershell
corepack pnpm apptoria task "Add a fourth line to the guide" --repo ..\testing-ground\turns-app --queue
Start-Sleep -Seconds 5
corepack pnpm apptoria status
corepack pnpm apptoria resume T-0004
corepack pnpm apptoria turn T-0003 --skip
```

Expected:
- `status` ends with

  ```
  Waiting for you (1)
    T-0003  human_review  [risk low: automatic merge is off]  Run: corepack pnpm apptoria review T-0003  (the change, its reviews, and the verdicts)  [1 task waits for its files]

  Waiting for a turn (1)
    T-0004  turns-app  behind T-0003 (human_review, waits for you)  docs/guide.md  since 16:08
  ```
- `resume T-0004` refuses with exit code 2: `T-0004 waits for its turn behind T-0003. Skip the turn: corepack pnpm apptoria turn T-0004 --skip`. Nothing runs.
- `turn T-0003 --skip` refuses with exit code 2: `T-0003 does not wait for a turn (state human_review).`

Now skip the turn of T-0004 (only you can):

```powershell
corepack pnpm apptoria turn T-0004 --skip
Start-Sleep -Seconds 45
corepack pnpm apptoria status
```

Expected:
- `[info] T-0004: Turn skipped by operator; it was behind T-0003 (docs/guide.md).`, then `Turn of T-0004 skipped by operator. It was behind T-0003 (docs/guide.md). It starts now from the current default branch; a collision is settled when the second of the two merges.` and `T-0004 is queued for the runner (0 of 3 slots in use)`. (`operator` is the name in `APPTORIA_OPERATOR`.)
- After the wait, `status` lists T-0004 under `done` (it merged on its own: its branch was up to date) and T-0003 still under `human_review`, now without the `[1 task waits for its files]` suffix.

T-0003 and T-0004 both appended a line at the end of the guide from the same starting point, so T-0003's branch now conflicts with `main`. Approve it:

```powershell
corepack pnpm apptoria approve T-0003
Start-Sleep -Seconds 20
corepack pnpm apptoria status T-0003
corepack pnpm apptoria review T-0003
```

Expected:
- `approve` prints

  ```
  Risk: low
  The default branch moved since this change was reviewed (2 commits by T-0004).
  Syncing first. It merges under your approval when the tests pass and the risk is not higher; otherwise it comes back to you.
  Follow: corepack pnpm apptoria status T-0003
  T-0003 is queued for the runner (0 of 3 slots in use)
  ```
- The factory merged `main` into the task branch, found the conflict in `docs/guide.md`, and sent it to the builder, whose second scripted step settles it and concludes the merge. The reviewers then looked only at the files that changed since they approved. Because the builder changed the change, your approval was not carried: T-0003 is back at `human_review`. `status T-0003` shows

  ```
  Sync 1 (round 2): needs the builder (merge_conflict): docs/guide.md; integrated, reviewed again
  Syncs: 1 of at most 3
  Review round: 3
  ```

  and `Failure records: no fault 1` (an overlap is no one's mistake). The notices (`corepack pnpm apptoria runner logs --notices --lines 6`) say `Your approval of T-0003 was for the change before it was integrated. It comes back to you after the review.` and `The default branch changed files this change also touches (docs/guide.md). Back to the builder to integrate; the reviewers look only at what changed.`
- `review T-0003` ends with `Sync 1 (round 2): needs the builder (merge_conflict): docs/guide.md; integrated, reviewed again` and `Review round 3 covered 1 of 1 files: the ones that changed since round 1`.

```powershell
corepack pnpm apptoria approve T-0003
git -C ..\testing-ground\turns-app log --oneline --graph -12
Get-Content ..\testing-ground\turns-app\docs\guide.md
```

Expected: `T-0003 is merged into main (<commit>). Nothing was pushed.`. The graph shows `Merge T-0003`, below it the builder's `Merge the default branch: keep both lines of the guide` with two parents, and `Merge T-0004`. The guide lists the lines of T-0001, T-0002, T-0004, and T-0003, and no conflict marker. You never edited a file.

## 5. Two tasks that each add a dependency (second Done criterion)

Each dependency task has its own script, so the runner restarts with the script of the first one, and the second one runs in this terminal at the same time.

```powershell
corepack pnpm apptoria runner stop
$env:APPTORIA_FAKE_SCRIPT = "examples/turns-smoke/script-left.json"
corepack pnpm apptoria runner start
corepack pnpm apptoria task "Add the left package and use it in src/a.txt" --repo ..\testing-ground\turns-app --queue
$env:APPTORIA_FAKE_SCRIPT = "examples/turns-smoke/script-right.json"
corepack pnpm apptoria task "Add the right package and use it in src/b.txt" --repo ..\testing-ground\turns-app --foreground --no-input
Start-Sleep -Seconds 15
corepack pnpm apptoria status
```

Expected:
- `The runner stopped.`, `Runner started (pid <n>). ...`, `Created T-0005: Add the left package (feature, en, project turns-app, budget $8)` and `T-0005 is queued for the runner ...`.
- The second task runs here while the runner builds T-0005 (its builder waits 10 seconds): `Created T-0006: Add the right package ...`, then `T-0006 is human_review: Risk medium: The change touches dependencies: package-lock.json, package.json. Waiting for your review. ...`. It never waited for a turn: both plans name `package.json`, but it is a shared file, so it does not count.
- `status` lists both under `human_review` with `[Risk medium: ...]`, and both in `Waiting for you` with `[risk medium]`. If T-0005 still shows `building`, wait a few seconds and run it again.

Approve both, the first one first:

```powershell
corepack pnpm apptoria approve T-0005
corepack pnpm apptoria approve T-0006
Start-Sleep -Seconds 20
corepack pnpm apptoria status T-0006
git -C ..\testing-ground\turns-app show main:package.json
git -C ..\testing-ground\turns-app show main:package-lock.json
git -C ..\testing-ground\turns-app log --oneline -6
```

Expected:
- `approve T-0005`: `Risk: medium`, `T-0005 is merged into main (<commit>). Nothing was pushed.`
- `approve T-0006`: `Risk: medium`, `The default branch moved since this change was reviewed (2 commits by T-0005).`, `Syncing first. It merges under your approval when the tests pass and the risk is not higher; otherwise it comes back to you.`, `Follow: corepack pnpm apptoria status T-0006`, and `T-0006 is queued for the runner ...`.
- After the wait, `status T-0006` shows `State: done: Merged; nothing to record` and, among its lines,

  ```
  Expected files (1): src/b.txt
  Turn: did not wait; files released (merged)
  Build start: default branch at <commit>, unchanged since the plan
  Sync 1 (round 2): shared files combined (package-lock.json regenerated, package.json: added dependencies: right), tests passed, approval carried
  Syncs: 1 of at most 3
  Review round: 3
  Last verdict: round 3, approve by rule
  Risk: medium (rules medium, model low)
  Risk gate: action_required: the change is medium risk
  Decision: approved by operator, risk medium at <time>, approved at <commit> and carried over the sync, merged into main as <commit>
  ```

  `Expected files` lists only `src/b.txt`: `package.json` and `package-lock.json` are shared files of the `web` stack and hold nothing.

  The factory merged `main` into T-0006's branch, combined `package.json` by keys, regenerated the lockfile with the product's command, ran the tests again on the result, checked the risk of the new head (not higher than what you approved), and merged under your approval. The decision names both heads: the one you approved and the synced one that merged. No reviewer ran again.
- `package.json` on `main` has both `"left": "file:./vendor/left"` and `"right": "file:./vendor/right"`, and `package-lock.json` has both `node_modules/left` and `node_modules/right`.
- The log shows, newest first: `Merge T-0006: Add the right package`, `chore(T-0006): regenerate the lockfile after the sync`, `Sync T-0006 with main at <commit>`, `Merge T-0005: Add the left package`, and the two task commits. You ran exactly two commands for the two changes. This is the second Done criterion.

## 6. Clean up

```powershell
corepack pnpm apptoria runner stop
corepack pnpm apptoria hooks remove --all
Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
Remove-Item -Recurse -Force .apptoria\turns-dry
Remove-Item -Recurse -Force ..\testing-ground\turns-app
corepack pnpm apptoria hooks install --all
```

Expected: `The runner stopped.`, `turns-app: removed pre-merge-commit, post-merge from ...`, and, for the last command (it runs against your real data folder), one line per real product or `No products yet`. If a `Remove-Item` says a file is in use, stop the runner again and repeat it.

If something fails, send the output of `corepack pnpm apptoria status`, `corepack pnpm apptoria status T-NNNN` of the task in question, `corepack pnpm apptoria turn`, and `corepack pnpm apptoria runner logs --lines 80`. None of them contains a key or a token.
