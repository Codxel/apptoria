# Risk smoke: a copy change merges on its own, a schema change waits for you, no API key

This walkthrough checks milestone 4's Done criterion on your own machine with the fake runner: no API key, no network, no cost. A copy change that the rules call low risk is merged into the test repo's local `main` by the factory on its own. A schema change under `migrations/` is high risk, waits at `human_review`, is refused by the merge hook when you try to merge it by hand, and merges when you run `apptoria approve`. Nothing is pushed.

Two scripts drive the fake engine:

- `copy-change.json`, "change the welcome text": puts the heading text in `src/locales/en.json`, shows it in `src/components/Welcome.tsx`, and adds a test. Every file is low-eligible (copy, a UI component, a test) and no line reaches data, the network, or the server, so the rules say low; the scripted classifier says low too.
- `schema-change.json`, "add a notes table": adds `migrations/0001_notes.sql` and a test. The plan declares the data model, so it needs your approval first; after the reviews the rules say high (rule H1, a database migration), so the classifier is not called at all. The script has no classifier entry on purpose.

Run everything from the factory folder in PowerShell, after `corepack pnpm install` and `corepack pnpm build`. Factory data goes to `.apptoria\risk-dry` (git-ignored). The test products live in `..\testing-ground`, next to the factory folder. The factory writes there only the task branches, the merges into `main` (steps 2, 5, and 6), and two merge hook files in each repo's `.git\hooks` (steps 2 and 6; step 6 removes them again).

## 1. Two test products (once)

Each is a git repo with one commit on `main` and an `npm test` script (git needs your name and email configured, as for any commit). `demo-app` is the one of [examples/fake-run](../fake-run/README.md); skip a product that already exists. The copy change writes the same files every time, so use a product where it has not been merged yet: after a full run of this walkthrough, delete the two folders and create them again, or use new names.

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
corepack pnpm apptoria doctor
```

Expected: `doctor` prints your git version (2.29 or later is needed for the merge hooks) and `Automatic merge: on (...)`.

## 2. The copy change merges on its own

```powershell
$env:APPTORIA_HOME = ".apptoria\risk-dry"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/risk-smoke/copy-change.json"
corepack pnpm apptoria task "change the welcome text" --repo ..\testing-ground\demo-app --foreground
git -C ..\testing-ground\demo-app log --oneline -3
corepack pnpm apptoria review T-0001
corepack pnpm apptoria hooks status
```

Expected:
- The task never asks you anything. It prints `T-0001: Merged automatically into main as <sha12> (risk low). Nothing was pushed` and ends with `T-0001 is done: Merged; nothing to record` (the task asked nothing and had one review round, so the learning step has nothing to learn from and calls no model).
- The log shows `Merge T-0001: Change the welcome text` on top of `main`.
- `review` shows `Risk: low`, `Rules: low`, `Model: low` with the classifier's reason, `Gate: success`, and `Decision: auto_merged by factory, risk low at ..., merged into main as <sha12>`.
- `hooks status` shows `demo-app: installed` and the hooks folder (`...\demo-app\.git\hooks`).

## 3. The schema change waits for you

```powershell
$env:APPTORIA_FAKE_SCRIPT = "examples/risk-smoke/schema-change.json"
corepack pnpm apptoria task "add a notes table" --repo ..\testing-ground\demo-app --foreground --no-input
corepack pnpm apptoria plan T-0002 --approve --foreground
corepack pnpm apptoria status
corepack pnpm apptoria review T-0002
git -C ..\testing-ground\demo-app log --oneline -1
```

Expected:
- The task parks at `T-0002 is plan_review: data_model`: a plan that changes the data model always needs your approval. (Without `--no-input` the terminal asks you right away; approving there is the same.)
- After `plan --approve` the task stops at `T-0002 is human_review: Risk high: The change touches migrations or the data schema: migrations/0001_notes.sql. Waiting for your review. Branch factory/T-0002-add-a-notes-table`.
- `status` lists it under `Waiting for you (1)` as `T-0002  human_review  [risk high]  Run: ... review T-0002`.
- `review` shows `Risk: high`, the hits `H1 The change touches migrations or the data schema: migrations/0001_notes.sql` and `S1 The spec declares a sensitive area` (the test reads the migration with `fs`, so `M6` is listed too), `Model: not run, the rules already say high`, and `Gate: action_required: the change is high risk`.
- `main` still ends at `Merge T-0001: Change the welcome text`.

## 4. The merge hook refuses a hand merge

```powershell
git -C ..\testing-ground\demo-app merge --no-ff factory/T-0002-add-a-notes-table
git -C ..\testing-ground\demo-app merge --abort
git -C ..\testing-ground\demo-app status --short
```

Expected: the merge is refused with `ApptorIA risk gate: this merge is refused.`, the line `T-0002 (factory/T-0002-add-a-notes-table): risk high, not approved.`, the rule reasons, the `review` and `approve` commands, and `Run now:  git merge --abort`. After `--abort`, `status --short` prints nothing: the repo is as before. (Finishing the merge with `git commit`, or `git merge --no-verify`, would override the gate on your own authority; the message says so.)

## 5. Your approval

```powershell
corepack pnpm apptoria approve T-0002
git -C ..\testing-ground\demo-app log --oneline -3
```

Expected: `Risk: high`, then `T-0002 is merged into main (<sha12>). Nothing was pushed.`, then `T-0002 is done: Merged; nothing to record`. The log shows `Merge T-0002: Add a notes table` on top. Your approval merges at any level.

## 6. The same through the runner (optional), then clean up

```powershell
$env:APPTORIA_FAKE_SCRIPT = "examples/risk-smoke/copy-change.json"
corepack pnpm apptoria runner start
corepack pnpm apptoria task "change the welcome text" --repo ..\testing-ground\demo-two
```

Expected: `Created T-0003 ...`, then `T-0003 is queued for the runner`. Close this window, open a new one in the factory folder, set the three variables of step 2 again (with the copy-change script), then:

```powershell
corepack pnpm apptoria status
corepack pnpm apptoria runner logs --notices
git -C ..\testing-ground\demo-two log --oneline -1
corepack pnpm apptoria runner stop
corepack pnpm apptoria hooks remove --all
Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
corepack pnpm apptoria hooks install --all
```

Expected: `status` shows T-0003 under `done` and nothing waiting for you; a notice says `T-0003: Merged automatically into main as <sha12> (risk low). Nothing was pushed`; the log of `demo-two` shows `Merge T-0003: Change the welcome text`; `The runner stopped.`. `hooks remove --all` deletes the hooks the dry run installed in the two test repos (it touches only the factory's own files). The last command runs against your real data folder and installs the hooks of your real products again, pointing at it; it prints one line per product, or `No products yet`.

Delete `.apptoria\risk-dry` when you are done. Nothing was pushed anywhere.

If something fails, send the output of `corepack pnpm apptoria status T-NNNN`, `corepack pnpm apptoria review T-NNNN`, `corepack pnpm apptoria hooks status`, and, for the runner, `corepack pnpm apptoria runner logs --lines 80`. None of them contains a key or a token.

## Real run (optional, needs the API key; expect $1 to $2)

Without the variables, in the factory folder:

```powershell
corepack pnpm apptoria task "Change the heading on the home page to 'Welcome back'" --repo ..\testing-ground\demo-app --budget 5 --foreground
corepack pnpm apptoria cost --by machine
```

Expected: either `done` with a merge commit on `main` (the rules and the model both said low), or `human_review` with the reasons. Both are correct; which one depends on what the builder touched. `cost` shows one `riskClassifier` row well under $0.25. To see the other side with a real model, run a task that adds a database table with `--budget 5`; it must stop at `human_review` with `Risk high` and `main` must not move.
