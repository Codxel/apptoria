# 0022. Risk gate and automatic merge

- Status: proposed (draft for the Operator to accept or edit)
- Date: 2026-12-07
- Author: Factory (drafted in milestone 4)
- Scope: factory
- Tags: merge, risk, approval, hooks, phase-1

## Context
Since milestone 3 every approved change waits for `factory approve` (decision 0021). Decision 0005 set the rule (the highest of code rules and a model wins) and decision 0013 moved its enforcement to a local merge gate and a hook. With a background runner, low-risk changes should not wait for the Operator.

## Decision
- After approval, code rules and a classifier machine set the risk; the final level is the maximum. The rules run first; migrations, schema, authentication, payments, infrastructure, deletions, product-critical paths, and declared sensitive areas are always high. The model can raise the level and never lower it. When the rules already say high, the model is not called.
- Anything that prevents a classification (a failure, a refusal, no budget, an invalid product config, an empty diff) counts as high. The task waits for the Operator; it is not blocked and nothing is retried.
- The result is recorded as the `risk-gate` check for the reviewed head. It passes only for low risk, a branch that is up to date with the default branch, and automatic merge switched on.
- A passing check lets the factory merge into the product's local default branch on its own, in the runner, with a merge commit, recorded with actor `factory` and the risk. It never pushes. A refused merge loses nothing and hands the task to the Operator.
- Medium, high, and every non-passing check wait for `factory review`, `approve`, or `reject`. The Operator's approval merges at any level.
- One function performs every merge, and it checks the gate first. Agents cannot merge.
- Every product repo gets a `pre-merge-commit` hook that refuses a hand merge of a task branch without a passing check or an approval, and a `post-merge` hook that warns after a fast-forward. The hooks hold no state; they ask the factory. They are not installed over a product's own hooks. They guard against a slip; the Operator can override them.
- Automatic merge can be turned off for the factory, a session, a product, or a task.

## Consequences
Amends 0021: the runner may now merge, but only through the gate, and only low risk. The mandatory metric "high-risk tasks merged without a human: 0" is enforced by the rules, the schema of the decision record, and one merge path. A low-risk change does not merge on its own when the default branch moved; syncing the branch is later work. In phase 2 the same check is posted on the pull request as the required `risk-gate` check, the automatic merge becomes a pull request merge, and branch protection replaces the hooks.
