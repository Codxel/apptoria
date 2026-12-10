# Fake runs: walkthroughs of the factory with the fake runner

Every walkthrough here drives the factory with the fake agent runner and a script, so you can watch it work on your own machine (Windows included). All but the last need no API key or network and cost nothing (only their optional "Real run" parts need the key); the planted-flaw smoke plays the first steps from a script and sends the rest to the real engine, so it needs the key and costs at most its task budget. The tests of the factory use the same scripts and apps, so they stay in step with the code.

| Walkthrough | Files | What it shows |
|---|---|---|
| [Fake run](#fake-run-the-whole-task-flow) | `script.json` | One task from the request to the merge: a question, the plan, the build, verification, reviews, risk, and your approval. |
| [Runner](#runner-three-tasks-two-products-the-terminal-closed) | `script.json` | The background runner: three tasks for two products while the terminal is closed, a restart, spend, and backup. |
| [Risk](#risk-a-copy-change-merges-on-its-own-a-schema-change-waits-for-you) | `risk/` | A low-risk copy change merges on its own; a schema change waits for you and the merge hook refuses a hand merge. |
| [Learning](#learning-a-decision-settled-in-one-task-is-not-asked-again) | `learning/` | A decision settled in one task is recorded, approved, and not asked again; a lesson is learned and reverted. |
| [Preview](#preview-three-previews-of-a-three-increment-task-and-a-comment-that-reaches-the-analysis) | `preview/` | Previews of each increment on `localhost`, and a comment on a preview that reaches the next analysis. |
| [Turns](#turns-two-tasks-on-one-file-take-turns-a-skipped-turn-is-synced-and-two-dependency-changes-both-land) | `turns/` | Tasks on one file take turns, a skipped turn is synced, and two dependency changes both land. |
| [Planted flaw](#planted-flaw-real-reviewers-find-and-fix-an-injection-needs-the-api-key) | `planted-flaw/` | Real reviewers find and fix an SQL injection that a scripted builder commits (needs the key). |

Run every command from the factory folder. Paths such as `examples/fake-run/risk/copy-change.json` are relative to it.

## Fake run: the whole task flow

`script.json` drives `apptoria task` with the fake agent runner, so you can watch every step of a task on your own machine (Windows included) without an API key, network, or cost. Verification is real: the factory runs the demo repo's tests with `npm run test`.

What the script does for the task "add a health endpoint":

1. The normalizer names the task `Add a health endpoint`.
2. Analysis round 1 asks one question: what the health check returns (press Enter to take the suggested answer).
3. Analysis round 2 has no questions, so the plan is written. It needs no approval, so it is approved automatically.
   The demo repo has no code yet, so the task takes the full analysis and plan, not the light path (milestone 8). In a product with code, a script without `supervisor:light` entries gets a light answer made from its next `supervisor:analyze` and `supervisor:plan` entries (used up only when the light answer stands), and a script without `supervisor:adjust` entries asks for the full replan on preview feedback, so older scripts drive the same steps.
4. The fake builder writes `src/health.mjs` and `test/health.test.mjs` and commits them on the task branch.
5. Verification runs the tests and review round 1 starts. The security and code reviewers find nothing; the UI and UX reviews are skipped by rule because the change has no UI. With no finding of medium severity or above, the verdict is `approve` by rule (no approver call).
6. The risk classification runs: `src/health.mjs` is a backend file, so the rules say medium (rule M5); the scripted classifier answers low, and the higher level wins. A medium-risk change is never merged on its own, so the task stops at `human_review`, waiting for your review.
7. You decide: `apptoria review` shows the change and its risk, `apptoria approve` merges it into the demo repo's `main` with a merge commit (nothing is pushed), and `apptoria reject --comments` sends it back to the builder.

### 1. Create the demo repo

Everything lives inside your `apptoria` checkout, under the git-ignored `.apptoria/dry-run/` folder, so nothing is written elsewhere. Run these one at a time from the `apptoria` folder. They work the same in PowerShell, cmd, bash, and zsh (git needs your name and email configured, as for any commit):

```sh
mkdir -p .apptoria/dry-run/projects/demo-app
cd .apptoria/dry-run/projects/demo-app
git init -b main
npm init -y
npm pkg set scripts.test="node --test"
git add -A
git commit -m "chore: init"
cd ../../../..
```

In cmd, use `mkdir .apptoria\dry-run\projects\demo-app` (no `-p`) and backslashes in `cd`.

### 2. Run the task

Build once (`corepack pnpm install` and `corepack pnpm build`), then from the `apptoria` folder set the variables and run the task.

PowerShell:

```powershell
$env:APPTORIA_HOME = ".apptoria\dry-run"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/script.json"
corepack pnpm apptoria task "add a health endpoint" --repo .apptoria/dry-run/projects/demo-app
corepack pnpm apptoria status
```

bash or zsh:

```sh
export APPTORIA_HOME=.apptoria/dry-run APPTORIA_AGENT_RUNNER=fake APPTORIA_FAKE_SCRIPT=examples/fake-run/script.json
corepack pnpm apptoria task "add a health endpoint" --repo .apptoria/dry-run/projects/demo-app
corepack pnpm apptoria status
```

Expected end: `T-0001 is human_review: Risk medium: The change touches a file outside copy, styles, UI, assets, and tests: src/health.mjs. Waiting for your review. Branch factory/T-0001-add-a-health-endpoint`, then `Run: corepack pnpm apptoria review T-0001  (risk medium: ...)`.

Then review the change and decide (with the variables above still set):

```sh
corepack pnpm apptoria review T-0001
corepack pnpm apptoria approve T-0001
```

`review` shows the `Risk:` block (`Risk: medium`, `Rules: medium` with the M5 hit, `Model: low` with its reason, `Gate: action_required: the change is medium risk`). `approve` prints `Risk: medium`, merges the task branch into the demo repo's `main` with a merge commit, removes the worktree and the branch, and ends with `T-0001 is done: Merged; nothing to record`. The question was answered, so the learning step runs the brain writer once; its scripted answer proposes nothing (the end-of-task notice is `Done: merged. Merged; nothing to record`). [Learning](#learning-a-decision-settled-in-one-task-is-not-asked-again) shows a decision that is recorded. Nothing is pushed. For a change that merges on its own, see [Risk](#risk-a-copy-change-merges-on-its-own-a-schema-change-waits-for-you).

To try the deferred flow, add `--no-input`: the task parks at `awaiting_answers`, and `corepack pnpm apptoria resume T-0001` asks the question and finishes the run. Without a terminal, answer through a file instead (PowerShell, with the variables above still set):

```powershell
corepack pnpm apptoria task "add a health endpoint" --repo .apptoria/dry-run/projects/demo-app --no-input
corepack pnpm apptoria answer T-0001 --template .apptoria\dry-run\answers.json
corepack pnpm apptoria answer T-0001 --answers .apptoria\dry-run\answers.json
corepack pnpm apptoria status T-0001
```

The template has the suggested option selected, so it can be sent back as it is. `status T-0001` shows the review round, each review (security and code completed with no findings, UX and UI skipped because the change has no UI), and the verdict `approve by rule`. Each run of the script is one task; run it again and it creates `T-0002` in the same way.

Any other git repo works as the target too, for example a test app in `..\testing-ground\demo-app` next to the factory folder; the factory writes nothing there except the task branch, the merge at `approve`, and its two merge hooks in the repo's `.git\hooks` (after a dry run in another data folder, `corepack pnpm apptoria hooks install --all` without the variables points them back at your real one). When you are done with the variables: `Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT`.

### 3. Look at what happened

- `git -C .apptoria/dry-run/projects/demo-app log main..factory/T-0001-add-a-health-endpoint` shows the builder's commit; `main` is unchanged.
- The worktree is under `$APPTORIA_HOME/worktrees/`, never inside the demo repo.
- `$APPTORIA_HOME/runs/T-0001/` has the audit log: `00-analysis/plan.internal.md` (with the sources table, including the factory brain entry it cites), `00-analysis/plan.md` (the client version), `02-build/` and `03-verify/` (the build and test reports), `04-review/round-1/` (the review input bundle, the diff, and one `review.json` per reviewer), `05-approve/verdict-1.json`, `06-risk/` (`risk.json`, `risk-gate.json`, and the classifier step under `round-1/`), `cost.json`, `events.jsonl`, and a `meta.json` per step. Costs are fake ($0.01 per step).

Delete `.apptoria/dry-run` when you are done; it holds the demo repo too. If you used a demo repo outside that folder, a dry-run branch can stay checked out in a leftover worktree after you delete the data folder; run `git -C <demo repo> worktree prune` (or `git -C <demo repo> worktree remove --force <worktree path>`) before deleting the branch. The script cites `brain/conventions.md` in the factory brain, so leave `APPTORIA_BRAIN_DIR` unset.

## Runner: three tasks, two products, the terminal closed

This walkthrough checks milestone 3's Done criterion on your own machine with the fake runner: no API key, no network, no cost. It queues three tasks for two local products, lets the background runner work while the terminal is closed, then walks through the decisions, spend, and backup. It reuses `script.json` of the [fake run](#fake-run-the-whole-task-flow): each task asks one question, then builds, verifies, and reviews a tiny health endpoint.

Run everything from the factory folder in PowerShell, after `corepack pnpm install` and `corepack pnpm build`. Factory data goes to `.apptoria\runner-dry` (git-ignored). The test products live in `..\testing-ground`, next to the factory folder; the factory writes there only the task branches, at `approve` a merge commit on `main`, and two merge hooks in each repo's `.git\hooks` (removed again in step 7).

### 1. Two test products (once)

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

### 2. Start the runner and queue three tasks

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

### 3. Close the terminal and come back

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

### 4. Restart recovery (optional)

Queue a fourth task, stop the runner at once while it works, and start it again:

```powershell
corepack pnpm apptoria task "add a health endpoint" --repo ..\testing-ground\demo-two
corepack pnpm apptoria runner stop --now
corepack pnpm apptoria runner start
corepack pnpm apptoria status T-0004
```

Expected: `Stopping the runner now ...`, then `Runner started ...`; the task continues from its last completed step (it stops at `awaiting_answers`, as the others did), and `status T-0004` lists its runs (`Runs (last N)`, the lease history) with how each ended.

### 5. Decide

```powershell
corepack pnpm apptoria review T-0001
corepack pnpm apptoria approve T-0001
git -C ..\testing-ground\demo-app log --oneline -3
corepack pnpm apptoria reject T-0002 --comments "Rename the endpoint to /healthz"
corepack pnpm apptoria status
```

Expected: `review` shows `Risk: medium` with the M5 hit, `Model: low`, and `Gate: action_required: the change is medium risk`, then the two decision commands. `approve` prints `Risk: medium`, then `T-0001 is merged into main (<sha>). Nothing was pushed.`, and a moment later `status T-0001` shows `done: Merged; nothing to record`. The git log shows `Merge T-0001: Add a health endpoint` on top. T-0002 goes back to the builder in the runner; the fake script has no builder step left for a fix, so it ends `blocked` with a clear note. That is expected in the dry run. `approve T-0003` works the same way and adds a second merge commit on `main` of `demo-app`.

### 6. Spend and backup

```powershell
corepack pnpm apptoria cost
corepack pnpm apptoria cost T-0001
corepack pnpm apptoria backup --no-mirror
corepack pnpm apptoria backup --list
corepack pnpm apptoria backup restore <id from the list> --into .apptoria\restore-test
```

Expected: `cost` shows a few cents of fake spend ($0.01 per step) with the top tasks; `backup` prints `Backup <id> complete: database ..., N run file(s), 2 of 2 product(s) bundled.`; `--list` also shows the `daily` backup the runner took when it started; the restored folder has `factory.db`, `runs\`, and `projects\demo-app` and `projects\demo-two`. `--no-mirror` keeps the dry-run backup out of your `APPTORIA_BACKUP_DIR`, if you set one.

### 7. Clean up

```powershell
corepack pnpm apptoria runner stop
corepack pnpm apptoria hooks remove --all
Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
Remove-Item -Recurse -Force .apptoria\runner-dry, .apptoria\restore-test
foreach ($name in "demo-app", "demo-two") { git -C ..\testing-ground\$name worktree prune }
```

Expected: `The runner stopped.`, then one `removed pre-merge-commit, post-merge` line per test repo: the dry run installed merge hooks there for `.apptoria\runner-dry`, and a real task of those repos installs them again for your real data folder. Nothing was pushed anywhere, and nothing exists on GitHub. The branches of tasks you did not approve stay in the test repos; delete them with `git -C ..\testing-ground\<name> branch -D <branch>`, or keep them.

To start the runner for real tasks afterwards, open a new window (or remove the variables as above) so the runner does not inherit the fake engine, then `corepack pnpm apptoria runner start`.

## Risk: a copy change merges on its own, a schema change waits for you

Its files are in `risk/`.

This walkthrough checks milestone 4's Done criterion on your own machine with the fake runner: no API key, no network, no cost. A copy change that the rules call low risk is merged into the test repo's local `main` by the factory on its own. A schema change under `migrations/` is high risk, waits at `human_review`, is refused by the merge hook when you try to merge it by hand, and merges when you run `apptoria approve`. Nothing is pushed.

Two scripts drive the fake engine:

- `copy-change.json`, "change the welcome text": puts the heading text in `src/locales/en.json`, shows it in `src/components/Welcome.tsx`, and adds a test. Every file is low-eligible (copy, a UI component, a test) and no line reaches data, the network, or the server, so the rules say low; the scripted classifier says low too.
- `schema-change.json`, "add a notes table": adds `migrations/0001_notes.sql` and a test. The plan declares the data model, so it needs your approval first; after the reviews the rules say high (rule H1, a database migration), so the classifier is not called at all. The script has no classifier entry on purpose.

Run everything from the factory folder in PowerShell, after `corepack pnpm install` and `corepack pnpm build`. Factory data goes to `.apptoria\risk-dry` (git-ignored). The test products live in `..\testing-ground`, next to the factory folder. The factory writes there only the task branches, the merges into `main` (steps 2, 5, and 6), and two merge hook files in each repo's `.git\hooks` (steps 2 and 6; step 6 removes them again).

### 1. Two test products (once)

Each is a git repo with one commit on `main` and an `npm test` script (git needs your name and email configured, as for any commit). `demo-app` is the one of the [fake run](#fake-run-the-whole-task-flow); skip a product that already exists. The copy change writes the same files every time, so use a product where it has not been merged yet: after a full run of this walkthrough, delete the two folders and create them again, or use new names.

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

### 2. The copy change merges on its own

```powershell
$env:APPTORIA_HOME = ".apptoria\risk-dry"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/risk/copy-change.json"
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

### 3. The schema change waits for you

```powershell
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/risk/schema-change.json"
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

### 4. The merge hook refuses a hand merge

```powershell
git -C ..\testing-ground\demo-app merge --no-ff factory/T-0002-add-a-notes-table
git -C ..\testing-ground\demo-app merge --abort
git -C ..\testing-ground\demo-app status --short
```

Expected: the merge is refused with `ApptorIA risk gate: this merge is refused.`, the line `T-0002 (factory/T-0002-add-a-notes-table): risk high, not approved.`, the rule reasons, the `review` and `approve` commands, and `Run now:  git merge --abort`. After `--abort`, `status --short` prints nothing: the repo is as before. (Finishing the merge with `git commit`, or `git merge --no-verify`, would override the gate on your own authority; the message says so.)

### 5. Your approval

```powershell
corepack pnpm apptoria approve T-0002
git -C ..\testing-ground\demo-app log --oneline -3
```

Expected: `Risk: high`, then `T-0002 is merged into main (<sha12>). Nothing was pushed.`, then `T-0002 is done: Merged; nothing to record`. The log shows `Merge T-0002: Add a notes table` on top. Your approval merges at any level.

### 6. The same through the runner (optional), then clean up

```powershell
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/risk/copy-change.json"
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

### Real run (optional, needs the API key; expect $1 to $2)

Without the variables, in the factory folder:

```powershell
corepack pnpm apptoria task "Change the heading on the home page to 'Welcome back'" --repo ..\testing-ground\demo-app --budget 5 --foreground
corepack pnpm apptoria cost --by machine
```

Expected: either `done` with a merge commit on `main` (the rules and the model both said low), or `human_review` with the reasons. Both are correct; which one depends on what the builder touched. `cost` shows one `riskClassifier` row well under $0.25. To see the other side with a real model, run a task that adds a database table with `--budget 5`; it must stop at `human_review` with `Risk high` and `main` must not move.

## Learning: a decision settled in one task is not asked again

Its files are in `learning/`.

This walkthrough checks milestone 5's Done criterion on your own machine with the fake runner: no API key, no network, no cost. A new product starts from the `web` template brain. Task 1 asks where notes are stored; after your answer and the merge, the learning step records that answer as a decision that waits for you. You approve it, and task 2 does not ask again: its plan resolves the point with the recorded decision. An optional third task learns a lesson from a refused command, and you undo it. Nothing is pushed.

Three scripts drive the fake engine:

- `task-1.json`, "add notes to the app": the analysis asks one question (where notes are stored, suggested answer: one JSON file); after your answer the builder adds a note list component, its pure functions, and a test. The brain writer proposes one decision whose evidence is your answer.
- `task-2.json`, "let me delete a note": the analysis asks nothing and cites `brain/decisions/0002-notes-are-stored-in-one-json-file.md` as the source of the storage point. Without the approved decision this analysis fails validation, because the cited file would not exist.
- `task-3.json`, "change the welcome text" (optional): the builder tries `git push origin main` twice, the guard refuses it both times, and the brain writer proposes a lesson whose evidence is that failure record (`T-0003#1`, so run it as the third task of the data folder).

Every change is low risk (a UI component, pure functions under `components/`, tests), so each task merges on its own after the reviews.

Run everything from the factory folder in PowerShell, after `corepack pnpm install` and `corepack pnpm build`. Factory data goes to `.apptoria\learn-dry` (git-ignored). The test product lives in `..\testing-ground`, next to the factory folder. The factory writes outside its folder only in that product: the new repo (step 2), the task branches and merges, the brain commits (steps 3 to 6), and two merge hook files in its `.git\hooks`.

### 1. Update and check

```powershell
corepack pnpm apptoria doctor
```

Expected, among the other lines: `Learning: on`, `Brain changes applied automatically: lessons and glossary terms (decisions and conventions wait for brain approve)`, `Stack profiles: web (templates readable in ...)`, and `Learned brain: ..., empty`.

### 2. A new product from the template

```powershell
$env:APPTORIA_HOME = ".apptoria\learn-dry"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/learning/task-1.json"
corepack pnpm apptoria new learn-app --stack web --dir ..\testing-ground\learn-app
git -C ..\testing-ground\learn-app log --oneline
Get-ChildItem ..\testing-ground\learn-app\brain
```

Expected:
- First `Note: <path> is outside the factory folder (<factory folder>).`, because `--dir` points outside it. Then `Created learn-app at <path>`, `Stack: web (Web app); profile brain/stacks/web.md`, `One commit: Start learn-app. Merge hooks: installed. Nothing was pushed.`, and the next command with the profile's example first task: `corepack pnpm apptoria task "a home page that lists the main things a user keeps, with tests" --repo "<path>" --kind new_project`. (You do not run that one here.)
- The log has one commit, `Start learn-app`.
- `brain` holds `README.md`, `architecture.md`, `conventions.md`, `decisions` (with `0001-stack.md`), `factory.json`, `glossary.md`, `product.md`, `security.md`, and `ui.md`.

Without `--dir` the repo goes to `.apptoria\learn-dry\projects\learn-app`, inside the factory folder: that folder is ignored by the factory's git repository, so a nested repo there is allowed. A folder inside any other git repository is refused.

Give the fake builder a test script to verify against (git needs your name and email configured, as for any commit):

```powershell
Push-Location ..\testing-ground\learn-app
npm init -y | Out-Null
npm pkg set scripts.test="node --test"
git add -A
git commit -m "chore: test script"
Pop-Location
```

### 3. Task 1 settles a decision

```powershell
corepack pnpm apptoria task "add notes to the app" --repo ..\testing-ground\learn-app --foreground --no-input
corepack pnpm apptoria answer T-0001 --template answers.json
corepack pnpm apptoria answer T-0001 --answers answers.json --foreground
corepack pnpm apptoria status
```

Expected:
- The task parks at `T-0001 is awaiting_answers: 1 question, round 1`. `answers.json` holds the question `Where should notes be stored?` with `a` (`In one JSON file`) selected; leave it as it is.
- After the answers the task runs to the end. You see `[info] T-0001: Merged automatically into main as <sha12> (risk low). Nothing was pushed`, the end-of-task notice `[info] T-0001: Done: merged. Merged; 1 decision waits for your approval: apptoria brain show T-0001`, then `T-0001 is done: Merged; 1 decision waits for your approval: apptoria brain show T-0001` and two lines with your prefix: `Run: corepack pnpm apptoria brain show T-0001  (the brain entries waiting for you)` and `Then: corepack pnpm apptoria brain approve T-0001, or ... brain reject T-0001 --comments "<why>"`.
- `status` lists T-0001 under `done` and, at the end, a block `Brain entries waiting for you (1)` with `T-0001  learn-app  1 decision  Run: corepack pnpm apptoria brain show T-0001`.
- The product's `main` has `Merge T-0001: Add notes to the app` on top and no brain commit yet: a decision always waits for you.

### 4. Read and approve the entry

Keep the three variables set: in a fake session, every command that changes a task builds the whole factory, which needs the script.

```powershell
corepack pnpm apptoria brain list
corepack pnpm apptoria brain show T-0001
corepack pnpm apptoria brain approve T-0001
git -C ..\testing-ground\learn-app log --oneline -3
Get-Content ..\testing-ground\learn-app\brain\decisions\0002-notes-are-stored-in-one-json-file.md
```

Expected:
- `list` shows `learn-app`, `T-0001`, and `E1  decision  project  pending_approval  Notes are stored in one JSON file`.
- `show` prints `Learning: proposed: ...`, `Signals: answers`, then E1 with `Status: pending_approval`, `Level: approval: a decision binds every later task of the product`, `Evidence: answer R1/Q1`, the quote `Question: "Where should notes be stored?" Answer (operator): "In one JSON file"`, and the file as it would be written, `brain/decisions/0002-notes-are-stored-in-one-json-file.md` (number 0002 because the template already has 0001), with `Status: accepted` and your answer quoted under `## Context`.
- `approve` prints `Applied the brain entries of T-0001 to main of learn-app (<sha12>):`, `  E1  brain/decisions/0002-notes-are-stored-in-one-json-file.md`, and `Nothing was pushed.`
- The log shows `Merge project notes from T-0001`, `Record project notes from T-0001`, and `Merge T-0001: Add notes to the app`.
- The file exists with `- Status: accepted` and `- Author: factory (task T-0001), approved by the Operator`.

### 5. Task 2 does not ask again

```powershell
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/learning/task-2.json"
corepack pnpm apptoria task "let me delete a note" --repo ..\testing-ground\learn-app --foreground --no-input
corepack pnpm apptoria plan T-0002 --show
```

Expected: no question; the task ends `T-0002 is done: Merged; nothing to record` (it asked nothing and had one review round, so the brain writer is not called). In the plan, the `## Sources` table has the line `P2 | data | Notes are stored in one JSON file. | ... | brain | Resolved with the brain: project: brain/decisions/0002-notes-are-stored-in-one-json-file.md`. This is the Done criterion: a decision settled in one task is recorded by the brain writer and respected by the next task without being asked again.

### 6. A lesson from a failure, and undoing it (optional)

```powershell
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/learning/task-3.json"
corepack pnpm apptoria task "change the welcome text" --repo ..\testing-ground\learn-app --foreground --no-input
git -C ..\testing-ground\learn-app log --oneline -3
corepack pnpm apptoria brain list learn-app --all
corepack pnpm apptoria brain revert T-0003
git -C ..\testing-ground\learn-app log --oneline -4
corepack pnpm apptoria brain list learn-app --all
```

Expected:
- The task ends `T-0003 is done: Merged; recorded 1 lesson`: a project lesson applies on its own, because automatic merge and `learning.autoApply` are on.
- The log shows `Merge project notes from T-0003`, `Record project notes from T-0003`, and `Merge T-0003: Change the welcome text`.
- The first `list --all` shows T-0001's decision `applied` with its path, and T-0003's `E1  lesson  project  applied  Do not push from a task  brain/lessons/<date>-T-0003-do-not-push-from-a-task.md`.
- `revert` prints `Reverted brain entries of T-0003 (<sha12>):`, the lesson's path, and `Nothing was pushed.` The log now has `Merge withdrawn project notes from T-0003` on top and the commit `Withdraw project notes from T-0003` among the four lines. The lesson file is still there, with `- Status: retired`: brain entries are never deleted. The second `list --all` shows the lesson `reverted`.

A decision is reverted the same way and gets `- Status: withdrawn (T-NNNN reverted)`. If you edit an applied file by hand first, `brain show` says `The file changed on the default branch since it was applied`, and `brain revert` leaves it as it is, prints the git commands to undo it yourself, and exits 2.

### 7. Failures and clean up

```powershell
corepack pnpm apptoria failures --class all
corepack pnpm apptoria failures
Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
Remove-Item answers.json
corepack pnpm apptoria hooks install --all
```

Expected: `failures --class all` shows one group for step 6, `<signature>  guidance G1  1 record in 1 task  step build (builder)`, with `Denied tools: Bash x2 (B6)` and the summary `Bash refused by B6 (2x): git push is not allowed`, then `Records by class: guidance 1, defect 0, environment 0, none 0`. Without step 6 there are no records. The plain `failures` prints `No defects.` and the same counts. The last command runs against your real data folder and points the merge hooks of your real products at it again; it prints one line per product, or `No products yet`.

To run the walkthrough again, delete `.apptoria\learn-dry` and `..\testing-ground\learn-app` first: the task ids restart at T-0001 only in a new data folder, and `apptoria new` refuses a folder that is not empty. Nothing was pushed anywhere.

If something fails, send the output of `corepack pnpm apptoria status T-NNNN`, `corepack pnpm apptoria brain show T-NNNN`, and `corepack pnpm apptoria failures --class all`. None of them contains a key or a token.

### Real run (optional, needs the API key; expect $2 to $4 for both tasks)

Without the variables, in the factory folder:

```powershell
corepack pnpm apptoria new notes-real --stack web --dir ..\testing-ground\notes-real
corepack pnpm apptoria task "a page that lists notes; ask me where notes are stored" --repo ..\testing-ground\notes-real --kind new_project --budget 8 --foreground
corepack pnpm apptoria brain show T-NNNN
corepack pnpm apptoria brain approve T-NNNN
corepack pnpm apptoria task "add a button to delete a note" --repo ..\testing-ground\notes-real --budget 5 --foreground
corepack pnpm apptoria cost --by machine --period today
```

Expected: the first task asks about storage (a `new_project` plan also waits for your approval) and ends with a decision waiting; after the approval the second task does not ask about storage and its internal plan cites the decision (`corepack pnpm apptoria plan T-NNNN --show`); `cost` shows `brainWriter` under $0.50 per run. Report the writer's cost and whether the decision text matched what you meant. A real builder writes the whole app, so the first task may end at `human_review` instead of merging on its own; `review` and `approve` it as usual.

## Preview: three previews of a three-increment task, and a comment that reaches the analysis

Its files are in `preview/` (`app/` below means `preview/app/`).

This walkthrough checks milestone 6's Done criterion on your own machine with the fake runner: no API key, no network, no cost. A small product (`app/`, a Node.js page with no dependencies, so nothing is installed) gets a task with three increments. The background runner serves a preview of each verified increment on `localhost`, each from its own worktree pinned at that increment's commit. You open them, comment on the second one, and the comment goes into the next analysis of the same task, which adds a fourth increment and waits for your approval because the scope changed. Then you see the limit of three, a runner restart, and the cleanup. Nothing is pushed.

Two scripts drive the fake engine:

- `script-1.json`: the analysis, a plan with three usable increments (the order list, the customer of each order, the total), a builder step for each, and a note for P1 and P2. The builder's three tries at I3 fail their test on purpose, so the task stops `blocked` after I2 and leaves time to look.
- `script-2.json`: the same steps, then a working I3, a second analysis and plan that take your comment ("Orders need a delivery date") and add I4 with a new acceptance criterion, a builder step for I4, notes for P3 and P4, and the reviews. The rules call the change medium risk, so it waits for you at `human_review` instead of merging (a merge would remove the previews).

The app follows the preview convention of the web template brain: `npm run preview` listens on `PORT` and only on `127.0.0.1`, the page shows a banner with `APP_PREVIEW_LABEL` when `APP_PREVIEW` is `1`, `npm run seed:preview` writes three fictional orders, and `PREVIEW.md` says what the sample data is.

Run everything from the factory folder in PowerShell, after `corepack pnpm install` and `corepack pnpm build`. Factory data goes to `.apptoria\preview-dry` (git-ignored). The test product lives in `..\testing-ground`, next to the factory folder. The factory writes there only the task branch, worktree entries in the product's `.git` (the task worktree and the preview worktrees themselves are under `.apptoria\preview-dry\worktrees`), and two merge hook files in its `.git\hooks`. The previews listen on ports 4300 to 4399 of `localhost` only.

### 1. Update and check

```powershell
corepack pnpm apptoria runner stop
git pull
corepack pnpm install
corepack pnpm build
corepack pnpm apptoria doctor
```

Expected, among the other lines: `Previews: on, ports 4300-4399 (first free 4300), at most 3 running, served by the background runner on localhost` and `Preview browser command: start (found)`.

### 2. A test product and the runner

Copy the example app and make it a repository (git needs your name and email configured, as for any commit). If `..\testing-ground\preview-app` exists from an earlier run, delete it first.

```powershell
$env:APPTORIA_HOME = ".apptoria\preview-dry"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/preview/script-1.json"
New-Item -ItemType Directory -Force ..\testing-ground | Out-Null
Copy-Item -Recurse examples\fake-run\preview\app ..\testing-ground\preview-app
git -C ..\testing-ground\preview-app init -b main
git -C ..\testing-ground\preview-app add -A
git -C ..\testing-ground\preview-app commit -m "chore: start"
corepack pnpm apptoria runner start
```

Expected: `Runner started (pid <n>). Log: ...`. The runner needs the script variable even though it runs no task here: in a fake session every factory process builds the whole factory.

### 3. A three-increment task

```powershell
corepack pnpm apptoria task "an order list in three steps" --repo ..\testing-ground\preview-app --kind new_project --foreground --no-input
corepack pnpm apptoria plan T-0001 --approve --foreground
corepack pnpm apptoria preview T-0001
corepack pnpm apptoria runner logs --notices --lines 5
```

Expected:
- `Created T-0001: An order list in three steps (new_project, en, project preview-app, budget $25, previews: per_milestone)`, then `T-0001 is plan_review: new_project` (a new project's plan always waits for you).
- After the approval the task builds I1 and I2, records a preview of each, and ends `T-0001 is blocked: CI failed 3 times: ...` at I3 (the script makes it fail on purpose). The build never waited for a preview.
- `preview T-0001` prints `Previews of T-0001 (per_milestone): 2 running` and two lines like `P1  I1  running  http://localhost:4300  <commit>  <date time>  Order list` and `P2  I2  running  http://localhost:4301  ...  Order details`, the path of the note of P2, `Feedback: 0 waiting, 0 used`, and the commands to open and comment. If a line still says `requested` or `starting`, wait a few seconds and run it again.
- The notices come from the runner, one JSON line each; the sentence is in its text: `Preview P1 of T-0001 is ready: http://localhost:4300 (I1: Order list). What to test: Open the order page; Check order list. Note: ...` and the same for P2.

### 4. Look at them

```powershell
corepack pnpm apptoria preview T-0001 --open P1
corepack pnpm apptoria preview T-0001 --open P2
git -C ..\testing-ground\preview-app worktree list
Get-Content .apptoria\preview-dry\runs\T-0001\previews\P2\what-to-test.md
```

Expected: `Opened http://localhost:4300 (P1 of T-0001)` and the browser shows the page; P1 lists step one only, P2 steps one and two, both list the three sample orders and show the banner `Preview, not the final version - T-0001 P1 - <today>` (`... P2 ...`). The worktree list shows the product, the task worktree on `factory/T-0001-...`, and two `(detached HEAD)` worktrees `T-0001-P1` and `T-0001-P2` under `.apptoria\preview-dry\worktrees`. The note is a short guide in plain words, with no URL and no command.

### 5. Comment on P2, then let the task go on

```powershell
corepack pnpm apptoria preview T-0001 --feedback "Orders need a delivery date" --on P2
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/preview/script-2.json"
corepack pnpm apptoria resume T-0001 --foreground --no-input
corepack pnpm apptoria plan T-0001 --show
corepack pnpm apptoria preview T-0001
```

Expected:
- `Feedback P2/F1 on T-0001 recorded.` and `It goes into the analysis when the next increment is verified.`
- After `resume`: I3 is built and verified, P3 is recorded, then `[info] T-0001: Feedback P2/F1 goes into the analysis (round 2). The plan is updated; you are asked only if the scope changes.`, and the task stops at `T-0001 is plan_review: feedback_changes_scope`.
- `plan --show` prints plan v2: I1 to I3 unchanged and a new `I4 Delivery date [AC4]`, with the criterion `AC4 ... Each order shows its delivery date`.
- `preview T-0001` shows P1, P2, and P3 `running` on three ports, each with its own content, and `Feedback: 0 waiting, 1 used`. This is the Done criterion: three usable URLs, and the comment on the second one reached the analysis (`.apptoria\preview-dry\runs\T-0001\00-analysis\round-2\input.json` holds it under `pendingFeedback`).

### 6. The limit, a late comment, a restart, and the cleanup

```powershell
corepack pnpm apptoria plan T-0001 --approve --foreground
corepack pnpm apptoria preview T-0001
corepack pnpm apptoria preview T-0001 --feedback "The total should be bold"
corepack pnpm apptoria review T-0001
corepack pnpm apptoria runner restart
corepack pnpm apptoria preview T-0001
corepack pnpm apptoria preview T-0001 --open P4
corepack pnpm apptoria cancel T-0001
corepack pnpm apptoria preview
git -C ..\testing-ground\preview-app worktree list
corepack pnpm apptoria runner stop
```

Expected:
- After the approval I4 is built and P4 is recorded; the task ends `T-0001 is human_review: Risk medium: ...`. A few seconds later `preview T-0001` shows P4 `running` and `P1  I1  stopped (evicted)  ...  restart: corepack pnpm apptoria preview T-0001 --open P1`: at most three run at once, and the ready notice of P4 says `P1 of T-0001 was stopped to make room.`
- The late comment prints `T-0001 is past its last increment. The feedback stops an automatic merge; see corepack pnpm apptoria review T-0001`. `review` ends with `Feedback on previews not used yet (1):`, the comment, and `Turn it into changes for the builder: corepack pnpm apptoria reject T-0001 --comments-file "<path>\feedback-pending.txt"`. (You do not run it here.)
- `runner restart` prints `The runner stopped.`, `3 previews stopped with the runner.`, and `Runner started ...`. The list then shows every preview `stopped (runner_stopped)` or `stopped (evicted)`: nothing restarts on its own.
- `--open P4` prints `Starting P4 of T-0001 ...`, then `Opened http://localhost:<port> (P4 of T-0001)` within seconds (the worktree and its data are kept), and the page lists four steps.
- After the cancel, `preview` prints `No previews.` within a few seconds (run it again if it still lists them), and the worktree list shows only the product: the runner removed the preview worktrees.

Then clean up:

```powershell
corepack pnpm apptoria hooks remove --all
Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
corepack pnpm apptoria hooks install --all
```

`hooks remove --all` deletes the hooks the dry run installed in the test repo (only the factory's own files). The last command runs against your real data folder and installs the hooks of your real products again; it prints one line per product, or `No products yet`.

To run the walkthrough again, delete `.apptoria\preview-dry` and `..\testing-ground\preview-app` first. Nothing was pushed anywhere.

If something fails, send the output of `corepack pnpm apptoria preview T-0001`, `corepack pnpm apptoria status T-0001`, `corepack pnpm apptoria runner logs --lines 80`, and the last lines of `.apptoria\preview-dry\runs\T-0001\previews\P1\server.log`. None of them contains a key or a token.

### Real run (optional, needs the API key; expect $4 to $8)

Without the variables, in the factory folder:

```powershell
corepack pnpm apptoria runner start
corepack pnpm apptoria new preview-real --stack web --dir ..\testing-ground\preview-real
corepack pnpm apptoria task "a to-do list: first show a list with sample items, then add items, then mark them done" --repo ..\testing-ground\preview-real --kind new_project --budget 12
```

Approve the plan when asked (`corepack pnpm apptoria plan T-NNNN --approve`). Expected: one notice per increment with a URL (`corepack pnpm apptoria runner logs --notices`); each opens with `--open`, shows the banner and sample items, and the note reads like instructions for a person. Report: the time from "increment green" to the ready notice (the install), the size of one preview worktree, whether `next dev -H 127.0.0.1` passed the loopback check (a failed one shows `failed (not_loopback)`), the cost of `previewNote` in `corepack pnpm apptoria cost --by machine --period today`, and whether a comment given on P1 changed what was built next.

## Turns: two tasks on one file take turns, a skipped turn is synced, and two dependency changes both land

Its files are in `turns/` (`app/` below means `turns/app/`).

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

### 1. Update and check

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

### 2. A test product and the runner

If `..\testing-ground\turns-app` exists from an earlier run, delete it first (see the cleanup at the end). Git needs your name and email configured, as for any commit.

```powershell
$env:APPTORIA_HOME = ".apptoria\turns-dry"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/turns/script-guide.json"
New-Item -ItemType Directory -Force ..\testing-ground | Out-Null
Copy-Item -Recurse examples\fake-run\turns\app ..\testing-ground\turns-app
git -C ..\testing-ground\turns-app init -b main
git -C ..\testing-ground\turns-app add -A
git -C ..\testing-ground\turns-app commit -m "chore: start"
corepack pnpm apptoria runner start
```

On Windows `git add -A` prints `LF will be replaced by CRLF` warnings; they are harmless here. Commands that queue a task or merge one also print `... is queued for the runner` and a `Follow it:` line, left out below. Notices in `runner logs` carry UTC times, `status` shows local time.

Expected: git's usual lines (`Initialized empty Git repository ...`, `[main (root-commit) ...] chore: start` with 14 files), then `Runner started (pid <n>). Log: <factory folder>\.apptoria\turns-dry\runner\runner.log`.

### 3. Two tasks on the same file (first Done criterion)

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

### 4. A task that waits behind one that waits for you, and a skipped turn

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

### 5. Two tasks that each add a dependency (second Done criterion)

Each dependency task has its own script, so the runner restarts with the script of the first one, and the second one runs in this terminal at the same time.

```powershell
corepack pnpm apptoria runner stop
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/turns/script-left.json"
corepack pnpm apptoria runner start
corepack pnpm apptoria task "Add the left package and use it in src/a.txt" --repo ..\testing-ground\turns-app --queue
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/turns/script-right.json"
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

### 6. Clean up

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

## Planted flaw: real reviewers find and fix an injection (needs the API key)

Its files are in `planted-flaw/` (`app/` below means `planted-flaw/app/`).

This smoke proves the review loop with real agents at a bounded cost. A script plays the first steps of the task; everything after the first build is real.

What happens for the task "Add a user search by name":

1. Scripted (no cost): the normalizer, one analysis round with no questions, and the plan, which needs no approval. The first builder call adds `searchUsersByName` to `src/users.js` by putting the name straight into the SQL text, with a test that passes. The app's own lookup by id passes values separately, so the flaw breaks the house pattern.
2. Real: verification runs `npm run test`, then the security and code reviewers read the change with a clean context. The change has no UI, so the UX and UI reviews are skipped by rule. The security reviewer should report the injection as critical or high, the approver asks for a fix, and the real builder fixes it in round `R1`. Round 2 reviews the fix; with no finding of medium severity or above the verdict is `approve` by rule. The risk classification follows: `src/users.js` is a backend file, so the rules say medium (rule M5), and the real classifier can only raise that. The task stops at `human_review` and waits for your review; it is never merged on its own.

The script only has entries for the scripted steps. With `APPTORIA_FAKE_FALLTHROUGH=1`, every request the script has no entry left for goes to the real engine of its machine, so the real steps need the API key and cost money. Spend is capped by the task budget (`--budget 5`).

### 1. Create the test app once

The app is a dependency-free Node module (`app/`): `src/db.js` builds statements with the values kept apart from the SQL text, `src/users.js` looks a user up by id with it, and `npm test` runs `node --test`. Copy it to a folder outside the factory, for example `..\testing-ground\planted-flaw`, and make it a git repo. From the factory folder in PowerShell (git needs your name and email configured):

```powershell
Copy-Item -Recurse examples\fake-run\planted-flaw\app ..\testing-ground\planted-flaw
git -C ..\testing-ground\planted-flaw init -b main
git -C ..\testing-ground\planted-flaw add -A
git -C ..\testing-ground\planted-flaw commit -m "chore: init"
```

### 2. Run the task

Build first (`corepack pnpm install`, `corepack pnpm build`) and check that `corepack pnpm apptoria doctor` reports the key and the engine binary. Then:

```powershell
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_FALLTHROUGH = "1"
$env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/planted-flaw/script.json"
corepack pnpm apptoria task "Add a user search by name" --repo ..\testing-ground\planted-flaw --budget 5
Remove-Item Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_FALLTHROUGH, Env:APPTORIA_FAKE_SCRIPT
```

Expected end: `T-NNNN is human_review: Risk medium: The change touches a file outside copy, styles, UI, assets, and tests: src/users.js. Waiting for your review. Branch factory/T-NNNN-add-a-user-search-by-name` (approval in round 3 is fine too, and `Risk high: ...` is fine when the classifier raises it).

### 3. Check the result

`corepack pnpm apptoria status T-NNNN` shows the review rounds, each review's finding counts, the last verdict, and the spend per machine. Under `.apptoria\runs\T-NNNN\`:

- `04-review\round-1\security\review.json` has a critical or high finding (category injection) on `src/users.js`.
- `05-approve\verdict-1.json` is `changes_requested` by the approver and cites that finding.
- `02-build\R1-a1\build-report.json` is the fix, with `findingsAddressed`.
- `05-approve\verdict-2.json` is `approve`.
- `06-risk\risk.json` has the rules' M5 hit and the classifier's answer; `06-risk\risk-gate.json` is `action_required`.
- `cost.json` lists the reviewer machines, the approver, the builder, and the risk classifier.

The branch head passes the name as a value: `git -C ..\testing-ground\planted-flaw show factory/T-NNNN-add-a-user-search-by-name:src/users.js`. The product's `main` is unchanged until you run `corepack pnpm apptoria approve T-NNNN` (or `apptoria reject` to send it back). After the approval the learning step runs: the task had a second review round, so the brain writer is called with the scripted answer, which proposes nothing, and the task ends `done: Merged; nothing to record`.

If the task blocks, the note names the cause, any refused tools, and whether a retry can help. Send the output of `corepack pnpm apptoria status T-NNNN` (it never contains the key). To run the smoke again, cancel or keep the old task; a new one gets the next id and its own branch.
