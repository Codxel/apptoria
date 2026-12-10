# Learning smoke: a decision settled in one task is not asked again, no API key

This walkthrough checks milestone 5's Done criterion on your own machine with the fake runner: no API key, no network, no cost. A new product starts from the `web` template brain. Task 1 asks where notes are stored; after your answer and the merge, the learning step records that answer as a decision that waits for you. You approve it, and task 2 does not ask again: its plan resolves the point with the recorded decision. An optional third task learns a lesson from a refused command, and you undo it. Nothing is pushed.

Three scripts drive the fake engine:

- `task-1.json`, "add notes to the app": the analysis asks one question (where notes are stored, suggested answer: one JSON file); after your answer the builder adds a note list component, its pure functions, and a test. The brain writer proposes one decision whose evidence is your answer.
- `task-2.json`, "let me delete a note": the analysis asks nothing and cites `brain/decisions/0002-notes-are-stored-in-one-json-file.md` as the source of the storage point. Without the approved decision this analysis fails validation, because the cited file would not exist.
- `task-3.json`, "change the welcome text" (optional): the builder tries `git push origin main` twice, the guard refuses it both times, and the brain writer proposes a lesson whose evidence is that failure record (`T-0003#1`, so run it as the third task of the data folder).

Every change is low risk (a UI component, pure functions under `components/`, tests), so each task merges on its own after the reviews.

Run everything from the factory folder in PowerShell, after `corepack pnpm install` and `corepack pnpm build`. Factory data goes to `.apptoria\learn-dry` (git-ignored). The test product lives in `..\testing-ground`, next to the factory folder. The factory writes outside its folder only in that product: the new repo (step 2), the task branches and merges, the brain commits (steps 3 to 6), and two merge hook files in its `.git\hooks`.

## 1. Update and check

```powershell
corepack pnpm apptoria doctor
```

Expected, among the other lines: `Learning: on`, `Brain changes applied automatically: lessons and glossary terms (decisions and conventions wait for brain approve)`, `Stack profiles: web (templates readable in ...)`, and `Learned brain: ..., empty`.

## 2. A new product from the template

```powershell
$env:APPTORIA_HOME = ".apptoria\learn-dry"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/learning-smoke/task-1.json"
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

## 3. Task 1 settles a decision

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

## 4. Read and approve the entry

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

## 5. Task 2 does not ask again

```powershell
$env:APPTORIA_FAKE_SCRIPT = "examples/learning-smoke/task-2.json"
corepack pnpm apptoria task "let me delete a note" --repo ..\testing-ground\learn-app --foreground --no-input
corepack pnpm apptoria plan T-0002 --show
```

Expected: no question; the task ends `T-0002 is done: Merged; nothing to record` (it asked nothing and had one review round, so the brain writer is not called). In the plan, the `## Sources` table has the line `P2 | data | Notes are stored in one JSON file. | ... | brain | Resolved with the brain: project: brain/decisions/0002-notes-are-stored-in-one-json-file.md`. This is the Done criterion: a decision settled in one task is recorded by the brain writer and respected by the next task without being asked again.

## 6. A lesson from a failure, and undoing it (optional)

```powershell
$env:APPTORIA_FAKE_SCRIPT = "examples/learning-smoke/task-3.json"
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

## 7. Failures and clean up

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

## Real run (optional, needs the API key; expect $2 to $4 for both tasks)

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
