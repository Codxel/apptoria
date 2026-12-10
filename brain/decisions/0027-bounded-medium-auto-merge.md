# 0027. Bounded medium auto merge and Operator acceptance of findings

- Status: accepted (by the Operator on 2026-12-09)
- Date: 2026-12-09
- Author: Factory (drafted in milestone 8)
- Scope: factory
- Tags: risk, merge, review, operator

## Context
Decision 0022 lets only low risk changes merge without the Operator. In the first real trial almost every task asked for the Operator's approval, and most of them were small, clean changes that the rules rated medium because of their size or their file types. One task also ended with no way out: the Operator agreed with the current design, but nothing let the Operator accept a review finding, so reviewers kept asking for the same change.

## Decision
A medium risk change merges automatically when it is bounded: both the rule risk and the model risk are at most medium; the review approved in the first round with no high or critical finding and no waiver; no finding was accepted by the Operator; verification passed with tests; the change touches no dependency, no sensitive area, and no critical path; it adds no new public route; it has fewer than 400 changed lines outside tests; the branch is up to date; the task is not a new project and did not ask for a manual merge. When any condition fails, the change waits for the Operator as before, and the status names the condition. The setting `risk.boundedMediumAutoMerge` turns this off.

The Operator can accept a review finding with `apptoria accept T-NNNN <finding> --reason`. An accepted finding is closed for the task, is recorded in the audit log with the reason, and does not raise the risk level. A task with an accepted finding never merges automatically. Critical security findings cannot be accepted this way.

## Consequences
This loosens decisions 0005 and 0022 for a narrow class of changes; high risk and anything sensitive still need the Operator. More small tasks finish without intervention. A wrong automatic merge of a medium change is possible in principle; the bounds keep it to small, tested, first-round-clean changes, and a merge stays a normal commit that can be reverted. The repeat trial measures whether the bounds are right.
