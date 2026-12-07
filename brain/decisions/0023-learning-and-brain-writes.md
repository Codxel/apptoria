# 0023. Learning and brain writes

- Status: proposed (draft for the Operator to accept or edit)
- Date: 2026-12-07
- Author: Factory (drafted in milestone 5)
- Scope: factory
- Tags: brain, learning, failures, templates, intake, phase-1

## Context
Until milestone 5 nothing a task settled or failed at outlived the task: the next task asked again and repeated the same refused command. `docs/brain.md` planned a brain writer after every merge, `brain/README.md` requires the Operator's approval for decisions, and decision 0018 asked that failures teach later tasks unless they are factory defects.

## Decision
- Every failure is recorded when it happens and classified by code: guidance (an agent or its work was corrected), defect (the factory's own wiring), environment (the Operator's account, limits, or repo), or none. Defects are reported to the Operator and fixed in code; they never become brain entries.
- After a merge, the `learning` step calls the brain writer machine only when the task has something to learn from. The writer proposes decisions, lessons, glossary terms, and conventions with evidence from the task. It writes no file, and a failure of this step never blocks a merged task.
- Code validates, deduplicates, and renders the proposals. A brain change is a commit that touches only `brain/` in the product, made by code on a short-lived branch from the default branch after the merge, checked by the `brain-gate`, merged with a merge commit, and never pushed.
- Lessons and glossary terms of a product are applied without the Operator when automatic merge and `learning.autoApply` are on. Decisions, conventions, anything that supersedes an entry, and every cross-product lesson wait for `factory brain approve`. `brain/security.md` and `brain/factory.json` are never changed by the factory.
- Cross-product lessons live in the factory data folder and are read as part of the factory layer. The tracked factory brain changes only through the Operator's own commits.
- Entries are never deleted. A wrong one is superseded, retired, or withdrawn by a new commit; `factory brain revert` does it.
- Prompts carry a bounded part of the brain: the core files, a capped index of current decisions, and a few lines of guidance chosen by code for the machine and the task. Everything else is found with `brain_search`.
- A new product starts from a stack profile: `factory new <project> --stack <profile>` copies the profile's template brain into a new local repository. The default profile is `web` (decision 0004).
- Requests from outside the terminal enter through the `IntakeChannel` port, are created once per external id, and get no more rights than a task typed by the Operator.

## Consequences
Amends `docs/brain.md`: the brain writer is the only source of brain proposals, and code is the only writer of brain files. A decision settled in one task is respected by the next after one approval. The Operator gets two new things to look at, `factory brain list` and `factory failures`. A misleading lesson can reach later tasks until it is reverted; limits on kind, size, and number bound the damage. In phase 2 a brain change is a small pull request with the required `brain-gate` check, the product brain lock becomes the merge queue, and intake adapters for GitHub issues and Sentry implement the port.
