# 0026. File turns and syncing at merge time

- Status: proposed
- Date: 2026-12-08
- Author: Factory (drafted in milestone 7, requested by the Operator)
- Scope: factory
- Tags: concurrency, merge, risk, runner, turns, phase-1

## Context
Since milestone 3 the runner works on up to three tasks at once, and since milestone 4 a low-risk change merges on its own. Two tasks of the same product that change the same file still collide: the second one finds the default branch moved, the gate reports `base_moved`, and the Operator gets a change to approve by hand, sometimes with a merge conflict to resolve. Milestones 4 and 5 deferred "syncing a task branch when the default branch moved". The plan of every task already lists the files it expects to touch (`affectedFiles`), and nothing used that list. The Operator settled the rules below before the design of milestone 7.

## Decision
- After a task's plan is approved and before it builds, code compares the plan's expected files with those of the other active tasks of the same product. No overlap: the task builds at once, in parallel. Overlap: the task waits its turn, first come first served. A later task never overtakes an earlier one on a file both want.
- A waiting task is in its own state, `awaiting_turn`. It has no run, no lease, and no runner slot, and it spends nothing.
- The comparison is on exact file paths from the repository root, compared without regard to letter case and with forward slashes, so the result is the same on Windows and Linux. A folder counts only when the plan names a folder. The plan's list is the claim; files the task changes beyond the list are added to it as they are verified.
- A task holds its files from the start of its build until it is merged or cancelled, also while it waits for the Operator at review or is blocked. A task whose plan is not approved yet holds nothing. `apptoria status` shows who waits for whom and for which files, and a notice comes when a task has waited a day behind one that waits for the Operator.
- When the task ahead reaches the default branch or is cancelled, the waiting task starts from the updated default branch with the same plan, plus a note for the builder of what changed in the plan's files. It is planned again only when code finds the plan no longer valid: a file it meant to change is gone, a file it meant to create exists, or a folder it named was emptied. One new plan per task; after that the task is blocked for the Operator.
- Only the Operator skips a turn: `apptoria turn T-NNNN --skip`. It is recorded, the task starts at once, and a collision is settled when the second of the two merges.
- Shared files do not count in the comparison. Each product has a short list in `brain/factory.json`, with defaults by stack profile; for `web`: `package.json` and the dependency lockfile (`pnpm-lock.yaml`, `package-lock.json`, `yarn.lock`). A product can add index files.
- At merge time a moved default branch no longer hands the change to the Operator. Code looks at what moved:
  - nothing, or only `brain/` (not `brain/factory.json`): merge as before;
  - no file in common with the change: the default branch is merged into the task branch, verification runs again, the approval is carried to the new head without new reviews, and the risk gate is checked for that head;
  - only shared files in common: they are combined by their rule, then the same;
  - files the change also touched, or a real conflict: back to the builder to integrate, and the reviewers look only at the files that changed since the head they reviewed.
- `package.json` is combined by keys when each side only added dependencies or scripts. Different versions of the same dependency, a change to the same script, or any other edit goes back to the builder. A lockfile is never merged: it is regenerated with the product's own package manager from the combined `package.json`. An index file is combined only when each side only added lines. The tests always run again after a combine, and a failure goes back to the builder with the reason.
- A synced head needs its own risk-gate check and its own risk classification (decision 0022). The risk rules, the single merge function, the merge hooks, and "the factory never pushes" stay as they are. The last check and the merge happen under a lock per product, so two changes cannot both pass and merge on top of each other.
- The Operator's approval carries over a sync that needed no builder, when the tests pass and the risk of the synced head is not higher than what was approved. The record names both heads. Otherwise the change comes back to the Operator.
- A task is synced at most three times (`sync.maxPerTask`); after that it waits for the Operator as before.
- The builder's tripwire no longer stops a build because the factory or the Operator moved the default branch forward. It still stops the task when the branch went backwards or gained a commit made with the builder's identity.
- Turns and syncing can each be turned off for the factory, a session, or a product.

## Consequences
Amends 0022: a low-risk change now merges on its own after the default branch moved, once it was synced, verified again, and checked by the gate for the new head; `base_moved` remains only for a change that could not be synced. Takes over the item deferred from milestones 4 and 5. Tasks of one product that touch the same files run one after the other, so a busy file slows work down instead of producing conflicts; a task left with the Operator holds its files until the Operator decides or skips the turn. The plan's file list now matters: a list that is too short leads to an integration round at merge time, a list that is too broad leads to waits. A combine or a regenerated lockfile runs the product's package manager on the Operator's PC, with the rights verification already has. In phase 2 the claims live in Postgres, the sync becomes "update the pull request branch", and the product merge lock becomes a merge queue.
