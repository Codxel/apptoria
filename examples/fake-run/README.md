# Fake run: the whole task flow with no API key

`script.json` drives `factory task` with the fake agent runner, so you can watch every step of a task on your own machine (Windows included) without an API key, network, or cost. Verification is real: the factory runs the demo repo's tests with `npm run test`.

What the script does for the task "add a health endpoint":

1. The normalizer names the task `Add a health endpoint`.
2. Analysis round 1 asks one question: what the health check returns (press Enter to take the suggested answer).
3. Analysis round 2 has no questions, so the plan is written. It needs no approval, so it is approved automatically.
4. The fake builder writes `src/health.mjs` and `test/health.test.mjs` and commits them on the task branch.
5. Verification runs the tests and review round 1 starts. The security and code reviewers find nothing; the UI and UX reviews are skipped by rule because the change has no UI. With no finding of medium severity or above, the verdict is `approve` by rule (no approver call), and the task stops at `risk` (risk classification and merge arrive in milestone 4).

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
corepack pnpm factory task "add a health endpoint" --repo .apptoria/dry-run/projects/demo-app
corepack pnpm factory status
```

bash or zsh:

```sh
export APPTORIA_HOME=.apptoria/dry-run APPTORIA_AGENT_RUNNER=fake APPTORIA_FAKE_SCRIPT=examples/fake-run/script.json
corepack pnpm factory task "add a health endpoint" --repo .apptoria/dry-run/projects/demo-app
corepack pnpm factory status
```

Expected end: `T-0001 is risk: Approved in round 1. Ready for risk classification and merge (milestone 4). Branch factory/T-0001-add-a-health-endpoint`.

To try the deferred flow, add `--no-input`: the task parks at `awaiting_answers`, and `corepack pnpm factory resume T-0001` asks the question and finishes the run. Without a terminal, `corepack pnpm factory answer T-0001 --template answers.json` writes the answers file and `corepack pnpm factory answer T-0001 --answers answers.json` submits it and finishes the run. Each run of the script is one task; run it again and it creates `T-0002` in the same way.

## 3. Look at what happened

- `git -C .apptoria/dry-run/projects/demo-app log main..factory/T-0001-add-a-health-endpoint` shows the builder's commit; `main` is unchanged.
- The worktree is under `$APPTORIA_HOME/worktrees/`, never inside the demo repo.
- `$APPTORIA_HOME/runs/T-0001/` has the audit log: `00-analysis/plan.internal.md` (with the sources table, including the factory brain entry it cites), `00-analysis/plan.md` (the client version), `cost.json`, `events.jsonl`, and a `meta.json` per step. Costs are fake ($0.01 per step).

Delete `.apptoria/dry-run` when you are done; it holds the demo repo too. The script cites `brain/conventions.md` in the factory brain, so leave `APPTORIA_BRAIN_DIR` unset.
