# 0021. Operator approval and the daily spend cap

- Status: proposed (draft for the Operator to accept or edit)
- Date: 2026-12-07
- Author: Factory (drafted in milestone 3)
- Scope: factory
- Tags: merge, approval, cost, budget, phase-1

## Context
From milestone 2 an approved change parked at `risk` and waited for the risk classifier of milestone 4; nothing could merge it. With a background runner, several tasks can finish while the Operator is away, so the Operator needs to review and merge them now, and spend needs a limit across tasks, not only per task.

## Decision
Until the risk classifier exists, every approved change waits for the Operator, who merges or rejects it with a command; and the factory's spend per day is capped.

Approval:
- `factory review T-NNNN` shows the change, its reviews, and its verdicts; it calls no model.
- `factory approve T-NNNN` merges the task branch into the product's local default branch with a merge commit `Merge T-NNNN: <title>`, on the Operator's authority, before the classifier exists. It requires the latest verdict to be `approve` for the current branch tip and a clean worktree, and it refuses a merge into a working tree with modified tracked files. A conflict aborts the merge and leaves the task unchanged. Product git hooks are disabled for factory-run git. Nothing is pushed.
- The decision (who, when, which head, the merge commit) is recorded in `06-risk/decision.json` and `06-risk/decisions.jsonl`, with `risk: null` for milestone 4 to fill.
- `factory reject T-NNNN --comments "..."` turns the comments into the next fix list (one change per paragraph), starts a fresh approval cycle, and reruns every applicable reviewer after the fix.
- Agents and the runner cannot approve or merge; only the Operator's command does.
- Milestone 4 keeps both commands and adds the classifier in front of them, the automatic merge for low risk, and the `pre-merge-commit` hook.
- Not yet confirmed by the Operator: this follows the default of the milestone 3 design (open point 2). The fallback, if the Operator prefers it, is an `approve` that only records the decision and prints the `git merge` command.

Daily cap:
- `limits.dailyBudgetUsd` in `factory.config.ts` caps the factory's spend per local day, all tasks together; the default is $30. `APPTORIA_DAILY_BUDGET_USD` overrides it, and `0` or `off` disables it.
- At the cap a task is not blocked: it waits until the next local midnight with a notice, and the runner continues it then. The runner starts no new task while over the cap. Each step's cap is the smallest of the machine's cap, the task's remainder, and the day's remainder.
- It is a soft cap: steps already running finish, so the overshoot is bounded by the caps of the steps in flight. The monthly spend limit on the API key remains the hard stop.
- A task blocked on its own budget can now continue: `factory resume T-NNNN --add-budget <usd>` raises it, with a notice naming who raised it and by how much.

## Consequences
Every merge in phase 1 has the Operator's name on it, so no change merges without a human until milestone 4, which adds a classifier in front of the same commands rather than a new path. Merges are always merge commits, which keeps an audit trail in the product's history. A day of runaway spend is bounded to about the cap plus the steps in flight, and capped tasks resume on their own the next day instead of needing a manual unblock. In phase 2 `approve` and `reject` are the same orchestrator entry points behind a pull request webhook, and the daily cap becomes a per-tenant quota.
