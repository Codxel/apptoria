# Preview smoke: three previews of a three-increment task, and a comment that reaches the analysis, no API key

This walkthrough checks milestone 6's Done criterion on your own machine with the fake runner: no API key, no network, no cost. A small product (`app/`, a Node.js page with no dependencies, so nothing is installed) gets a task with three increments. The background runner serves a preview of each verified increment on `localhost`, each from its own worktree pinned at that increment's commit. You open them, comment on the second one, and the comment goes into the next analysis of the same task, which adds a fourth increment and waits for your approval because the scope changed. Then you see the limit of three, a runner restart, and the cleanup. Nothing is pushed.

Two scripts drive the fake engine:

- `script-1.json`: the analysis, a plan with three usable increments (the order list, the customer of each order, the total), a builder step for each, and a note for P1 and P2. The builder's three tries at I3 fail their test on purpose, so the task stops `blocked` after I2 and leaves time to look.
- `script-2.json`: the same steps, then a working I3, a second analysis and plan that take your comment ("Orders need a delivery date") and add I4 with a new acceptance criterion, a builder step for I4, notes for P3 and P4, and the reviews. The rules call the change medium risk, so it waits for you at `human_review` instead of merging (a merge would remove the previews).

The app follows the preview convention of the web template brain: `npm run preview` listens on `PORT` and only on `127.0.0.1`, the page shows a banner with `APP_PREVIEW_LABEL` when `APP_PREVIEW` is `1`, `npm run seed:preview` writes three fictional orders, and `PREVIEW.md` says what the sample data is.

Run everything from the factory folder in PowerShell, after `corepack pnpm install` and `corepack pnpm build`. Factory data goes to `.apptoria\preview-dry` (git-ignored). The test product lives in `..\testing-ground`, next to the factory folder. The factory writes there only the task branch, worktree entries in the product's `.git` (the task worktree and the preview worktrees themselves are under `.apptoria\preview-dry\worktrees`), and two merge hook files in its `.git\hooks`. The previews listen on ports 4300 to 4399 of `localhost` only.

## 1. Update and check

```powershell
corepack pnpm apptoria runner stop
git pull
corepack pnpm install
corepack pnpm build
corepack pnpm apptoria doctor
```

Expected, among the other lines: `Previews: on, ports 4300-4399 (first free 4300), at most 3 running, served by the background runner on localhost` and `Preview browser command: start (found)`.

## 2. A test product and the runner

Copy the example app and make it a repository (git needs your name and email configured, as for any commit). If `..\testing-ground\preview-app` exists from an earlier run, delete it first.

```powershell
$env:APPTORIA_HOME = ".apptoria\preview-dry"
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_SCRIPT = "examples/preview-smoke/script-1.json"
New-Item -ItemType Directory -Force ..\testing-ground | Out-Null
Copy-Item -Recurse examples\preview-smoke\app ..\testing-ground\preview-app
git -C ..\testing-ground\preview-app init -b main
git -C ..\testing-ground\preview-app add -A
git -C ..\testing-ground\preview-app commit -m "chore: start"
corepack pnpm apptoria runner start
```

Expected: `Runner started (pid <n>). Log: ...`. The runner needs the script variable even though it runs no task here: in a fake session every factory process builds the whole factory.

## 3. A three-increment task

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

## 4. Look at them

```powershell
corepack pnpm apptoria preview T-0001 --open P1
corepack pnpm apptoria preview T-0001 --open P2
git -C ..\testing-ground\preview-app worktree list
Get-Content .apptoria\preview-dry\runs\T-0001\previews\P2\what-to-test.md
```

Expected: `Opened http://localhost:4300 (P1 of T-0001)` and the browser shows the page; P1 lists step one only, P2 steps one and two, both list the three sample orders and show the banner `Preview, not the final version - T-0001 P1 - <today>` (`... P2 ...`). The worktree list shows the product, the task worktree on `factory/T-0001-...`, and two `(detached HEAD)` worktrees `T-0001-P1` and `T-0001-P2` under `.apptoria\preview-dry\worktrees`. The note is a short guide in plain words, with no URL and no command.

## 5. Comment on P2, then let the task go on

```powershell
corepack pnpm apptoria preview T-0001 --feedback "Orders need a delivery date" --on P2
$env:APPTORIA_FAKE_SCRIPT = "examples/preview-smoke/script-2.json"
corepack pnpm apptoria resume T-0001 --foreground --no-input
corepack pnpm apptoria plan T-0001 --show
corepack pnpm apptoria preview T-0001
```

Expected:
- `Feedback P2/F1 on T-0001 recorded.` and `It goes into the analysis when the next increment is verified.`
- After `resume`: I3 is built and verified, P3 is recorded, then `[info] T-0001: Feedback P2/F1 goes into the analysis (round 2). The plan is updated; you are asked only if the scope changes.`, and the task stops at `T-0001 is plan_review: feedback_changes_scope`.
- `plan --show` prints plan v2: I1 to I3 unchanged and a new `I4 Delivery date [AC4]`, with the criterion `AC4 ... Each order shows its delivery date`.
- `preview T-0001` shows P1, P2, and P3 `running` on three ports, each with its own content, and `Feedback: 0 waiting, 1 used`. This is the Done criterion: three usable URLs, and the comment on the second one reached the analysis (`.apptoria\preview-dry\runs\T-0001\00-analysis\round-2\input.json` holds it under `pendingFeedback`).

## 6. The limit, a late comment, a restart, and the cleanup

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

## Real run (optional, needs the API key; expect $4 to $8)

Without the variables, in the factory folder:

```powershell
corepack pnpm apptoria runner start
corepack pnpm apptoria new preview-real --stack web --dir ..\testing-ground\preview-real
corepack pnpm apptoria task "a to-do list: first show a list with sample items, then add items, then mark them done" --repo ..\testing-ground\preview-real --kind new_project --budget 12
```

Approve the plan when asked (`corepack pnpm apptoria plan T-NNNN --approve`). Expected: one notice per increment with a URL (`corepack pnpm apptoria runner logs --notices`); each opens with `--open`, shows the banner and sample items, and the note reads like instructions for a person. Report: the time from "increment green" to the ready notice (the install), the size of one preview worktree, whether `next dev -H 127.0.0.1` passed the loopback check (a failed one shows `failed (not_loopback)`), the cost of `previewNote` in `corepack pnpm apptoria cost --by machine --period today`, and whether a comment given on P1 changed what was built next.
