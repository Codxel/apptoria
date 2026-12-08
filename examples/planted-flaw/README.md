# Planted flaw: real reviewers find and fix an injection

This smoke proves the review loop with real agents at a bounded cost. A script plays the first steps of the task; everything after the first build is real.

What happens for the task "Add a user search by name":

1. Scripted (no cost): the normalizer, one analysis round with no questions, and the plan, which needs no approval. The first builder call adds `searchUsersByName` to `src/users.js` by putting the name straight into the SQL text, with a test that passes. The app's own lookup by id passes values separately, so the flaw breaks the house pattern.
2. Real: verification runs `npm run test`, then the security and code reviewers read the change with a clean context. The change has no UI, so the UX and UI reviews are skipped by rule. The security reviewer should report the injection as critical or high, the approver asks for a fix, and the real builder fixes it in round `R1`. Round 2 reviews the fix; with no finding of medium severity or above the verdict is `approve` by rule. The risk classification follows: `src/users.js` is a backend file, so the rules say medium (rule M5), and the real classifier can only raise that. The task stops at `human_review` and waits for your review; it is never merged on its own.

The script only has entries for the scripted steps. With `APPTORIA_FAKE_FALLTHROUGH=1`, every request the script has no entry left for goes to the real engine of its machine, so the real steps need the API key and cost money. Spend is capped by the task budget (`--budget 5`).

## 1. Create the test app once

The app is a dependency-free Node module (`app/`): `src/db.js` builds statements with the values kept apart from the SQL text, `src/users.js` looks a user up by id with it, and `npm test` runs `node --test`. Copy it to a folder outside the factory, for example `..\testing-ground\planted-flaw`, and make it a git repo. From the factory folder in PowerShell (git needs your name and email configured):

```powershell
Copy-Item -Recurse examples\planted-flaw\app ..\testing-ground\planted-flaw
git -C ..\testing-ground\planted-flaw init -b main
git -C ..\testing-ground\planted-flaw add -A
git -C ..\testing-ground\planted-flaw commit -m "chore: init"
```

## 2. Run the task

Build first (`corepack pnpm install`, `corepack pnpm build`) and check that `corepack pnpm apptoria doctor` reports the key and the engine binary. Then:

```powershell
$env:APPTORIA_AGENT_RUNNER = "fake"
$env:APPTORIA_FAKE_FALLTHROUGH = "1"
$env:APPTORIA_FAKE_SCRIPT = "examples/planted-flaw/script.json"
corepack pnpm apptoria task "Add a user search by name" --repo ..\testing-ground\planted-flaw --budget 5
Remove-Item Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_FALLTHROUGH, Env:APPTORIA_FAKE_SCRIPT
```

Expected end: `T-NNNN is human_review: Risk medium: The change touches a file outside copy, styles, UI, assets, and tests: src/users.js. Waiting for your review. Branch factory/T-NNNN-add-a-user-search-by-name` (approval in round 3 is fine too, and `Risk high: ...` is fine when the classifier raises it).

## 3. Check the result

`corepack pnpm apptoria status T-NNNN` shows the review rounds, each review's finding counts, the last verdict, and the spend per machine. Under `.apptoria\runs\T-NNNN\`:

- `04-review\round-1\security\review.json` has a critical or high finding (category injection) on `src/users.js`.
- `05-approve\verdict-1.json` is `changes_requested` by the approver and cites that finding.
- `02-build\R1-a1\build-report.json` is the fix, with `findingsAddressed`.
- `05-approve\verdict-2.json` is `approve`.
- `06-risk\risk.json` has the rules' M5 hit and the classifier's answer; `06-risk\risk-gate.json` is `action_required`.
- `cost.json` lists the reviewer machines, the approver, the builder, and the risk classifier.

The branch head passes the name as a value: `git -C ..\testing-ground\planted-flaw show factory/T-NNNN-add-a-user-search-by-name:src/users.js`. The product's `main` is unchanged until you run `corepack pnpm apptoria approve T-NNNN` (or `apptoria reject` to send it back). After the approval the learning step runs: the task had a second review round, so the brain writer is called with the scripted answer, which proposes nothing, and the task ends `done: Merged; nothing to record`.

If the task blocks, the note names the cause, any refused tools, and whether a retry can help. Send the output of `corepack pnpm apptoria status T-NNNN` (it never contains the key). To run the smoke again, cancel or keep the old task; a new one gets the next id and its own branch.
