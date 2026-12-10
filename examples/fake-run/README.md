# Fake run: the whole task flow with no API key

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

## 1. Create the demo repo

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

## 2. Run the task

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

`review` shows the `Risk:` block (`Risk: medium`, `Rules: medium` with the M5 hit, `Model: low` with its reason, `Gate: action_required: the change is medium risk`). `approve` prints `Risk: medium`, merges the task branch into the demo repo's `main` with a merge commit, removes the worktree and the branch, and ends with `T-0001 is done: Merged; nothing to record`. The question was answered, so the learning step runs the brain writer once; its scripted answer proposes nothing (the end-of-task notice is `Done: merged. Merged; nothing to record`). [examples/learning-smoke](../learning-smoke/README.md) shows a decision that is recorded. Nothing is pushed. For a change that merges on its own, see [examples/risk-smoke](../risk-smoke/README.md).

To try the deferred flow, add `--no-input`: the task parks at `awaiting_answers`, and `corepack pnpm apptoria resume T-0001` asks the question and finishes the run. Without a terminal, answer through a file instead (PowerShell, with the variables above still set):

```powershell
corepack pnpm apptoria task "add a health endpoint" --repo .apptoria/dry-run/projects/demo-app --no-input
corepack pnpm apptoria answer T-0001 --template .apptoria\dry-run\answers.json
corepack pnpm apptoria answer T-0001 --answers .apptoria\dry-run\answers.json
corepack pnpm apptoria status T-0001
```

The template has the suggested option selected, so it can be sent back as it is. `status T-0001` shows the review round, each review (security and code completed with no findings, UX and UI skipped because the change has no UI), and the verdict `approve by rule`. Each run of the script is one task; run it again and it creates `T-0002` in the same way.

Any other git repo works as the target too, for example a test app in `..\testing-ground\demo-app` next to the factory folder; the factory writes nothing there except the task branch, the merge at `approve`, and its two merge hooks in the repo's `.git\hooks` (after a dry run in another data folder, `corepack pnpm apptoria hooks install --all` without the variables points them back at your real one). When you are done with the variables: `Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT`.

## 3. Look at what happened

- `git -C .apptoria/dry-run/projects/demo-app log main..factory/T-0001-add-a-health-endpoint` shows the builder's commit; `main` is unchanged.
- The worktree is under `$APPTORIA_HOME/worktrees/`, never inside the demo repo.
- `$APPTORIA_HOME/runs/T-0001/` has the audit log: `00-analysis/plan.internal.md` (with the sources table, including the factory brain entry it cites), `00-analysis/plan.md` (the client version), `02-build/` and `03-verify/` (the build and test reports), `04-review/round-1/` (the review input bundle, the diff, and one `review.json` per reviewer), `05-approve/verdict-1.json`, `06-risk/` (`risk.json`, `risk-gate.json`, and the classifier step under `round-1/`), `cost.json`, `events.jsonl`, and a `meta.json` per step. Costs are fake ($0.01 per step).

Delete `.apptoria/dry-run` when you are done; it holds the demo repo too. If you used a demo repo outside that folder, a dry-run branch can stay checked out in a leftover worktree after you delete the data folder; run `git -C <demo repo> worktree prune` (or `git -C <demo repo> worktree remove --force <worktree path>`) before deleting the branch. The script cites `brain/conventions.md` in the factory brain, so leave `APPTORIA_BRAIN_DIR` unset.
