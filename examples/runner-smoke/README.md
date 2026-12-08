# Runner smoke: three tasks, two products, the terminal closed, no API key

This walkthrough checks milestone 3's Done criterion on your own machine with the fake runner: no API key, no network, no cost. It queues three tasks for two local products, lets the background runner work while the terminal is closed, then walks through the decisions, spend, and backup. It reuses the script of [examples/fake-run](../fake-run/README.md): each task asks one question, then builds, verifies, and reviews a tiny health endpoint.

Run everything from the factory folder in PowerShell, after `corepack pnpm install` and `corepack pnpm build`. Factory data goes to `.apptoria\runner-dry` (git-ignored). The test products live in `..\testing-ground`, next to the factory folder; the factory writes there only the task branches, at `approve` a merge commit on `main`, and two merge hooks in each repo's `.git\hooks` (removed again in step 7).

## 1. Two test products (once)

Each is a git repo with one commit on `main` and an `npm test` script (git needs your name and email configured, as for any commit). Skip a product that already exists, but only if it has no `factory/T-...` branches or worktrees from an earlier dry run: task ids start again at T-0001 in a new data folder, and git refuses a branch that another worktree has checked out (the task then blocks with that message). List them with `git -C ..\testing-ground\demo-app worktree list` and `git -C ..\testing-ground\demo-app branch --list factory/*`.

```powershell
foreach ($name in "demo-app", "demo-two") {
  $dir = "..\testing-ground\$name"
  if (-not (Test-Path $dir)) {
    New-Item -ItemType Directory -Force $dir | Out-Null
    git -C $dir init -b main
    Push-Location $dir
    npm init -y | Out-Null
    npm pkg set scripts.test="node --test"
    Pop-Location
    git -C $dir add -A
    git -C $dir commit -m "chore: init"
  }
}
```

## 2. Start the runner and queue three tasks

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

Expected: `Runner started (pid N)`, then three `Created T-000N ...` lines, each followed by `T-000N is queued for the runner (N of 3 slots in use)`. `runner status` shows `Runner: running (pid N, ... of 3 slots, ...)`. The runner inherits the three variables from this window, so it runs the fake engine.

## 3. Close the terminal and come back

Close the PowerShell window. Wait a minute. Open a new one in the factory folder, set the same three variables again (they tell the CLI which data folder to read), then:

```powershell
corepack pnpm apptoria status
corepack pnpm apptoria runner logs --notices
```

Expected: `Runner: running ...`; each task at `awaiting_answers` and listed under `Waiting for you (3)` with its command. Answer each through a file; it goes back to the runner by itself:

```powershell
foreach ($id in "T-0001", "T-0002", "T-0003") {
  corepack pnpm apptoria answer $id --template ".apptoria\runner-dry\answers-$id.json"
  corepack pnpm apptoria answer $id --answers ".apptoria\runner-dry\answers-$id.json"
}
corepack pnpm apptoria status
```

Expected: each `answer` ends with `T-000N is queued for the runner`; a few seconds later `status` shows the three tasks at `human_review` with `Risk medium: The change touches a file outside copy, styles, UI, assets, and tests: src/health.mjs. Waiting for your review. ...` and `Waiting for you (3)`, each with `[risk medium]`. The runner classified them; a backend change is never merged on its own. No task ran in the foreground.

## 4. Restart recovery (optional)

Queue a fourth task, stop the runner at once while it works, and start it again:

```powershell
corepack pnpm apptoria task "add a health endpoint" --repo ..\testing-ground\demo-two
corepack pnpm apptoria runner stop --now
corepack pnpm apptoria runner start
corepack pnpm apptoria status T-0004
```

Expected: `Stopping the runner now ...`, then `Runner started ...`; the task continues from its last completed step (it stops at `awaiting_answers`, as the others did), and `status T-0004` lists its runs (`Runs (last N)`, the lease history) with how each ended.

## 5. Decide

```powershell
corepack pnpm apptoria review T-0001
corepack pnpm apptoria approve T-0001
git -C ..\testing-ground\demo-app log --oneline -3
corepack pnpm apptoria reject T-0002 --comments "Rename the endpoint to /healthz"
corepack pnpm apptoria status
```

Expected: `review` shows `Risk: medium` with the M5 hit, `Model: low`, and `Gate: action_required: the change is medium risk`, then the two decision commands. `approve` prints `Risk: medium`, then `T-0001 is merged into main (<sha>). Nothing was pushed.`, and a moment later `status T-0001` shows `done: Merged; nothing to record`. The git log shows `Merge T-0001: Add a health endpoint` on top. T-0002 goes back to the builder in the runner; the fake script has no builder step left for a fix, so it ends `blocked` with a clear note. That is expected in the dry run. `approve T-0003` works the same way and adds a second merge commit on `main` of `demo-app`.

## 6. Spend and backup

```powershell
corepack pnpm apptoria cost
corepack pnpm apptoria cost T-0001
corepack pnpm apptoria backup --no-mirror
corepack pnpm apptoria backup --list
corepack pnpm apptoria backup restore <id from the list> --into .apptoria\restore-test
```

Expected: `cost` shows a few cents of fake spend ($0.01 per step) with the top tasks; `backup` prints `Backup <id> complete: database ..., N run file(s), 2 of 2 product(s) bundled.`; `--list` also shows the `daily` backup the runner took when it started; the restored folder has `factory.db`, `runs\`, and `projects\demo-app` and `projects\demo-two`. `--no-mirror` keeps the dry-run backup out of your `APPTORIA_BACKUP_DIR`, if you set one.

## 7. Clean up

```powershell
corepack pnpm apptoria runner stop
corepack pnpm apptoria hooks remove --all
Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
Remove-Item -Recurse -Force .apptoria\runner-dry, .apptoria\restore-test
foreach ($name in "demo-app", "demo-two") { git -C ..\testing-ground\$name worktree prune }
```

Expected: `The runner stopped.`, then one `removed pre-merge-commit, post-merge` line per test repo: the dry run installed merge hooks there for `.apptoria\runner-dry`, and a real task of those repos installs them again for your real data folder. Nothing was pushed anywhere, and nothing exists on GitHub. The branches of tasks you did not approve stay in the test repos; delete them with `git -C ..\testing-ground\<name> branch -D <branch>`, or keep them.

To start the runner for real tasks afterwards, open a new window (or remove the variables as above) so the runner does not inherit the fake engine, then `corepack pnpm apptoria runner start`.
