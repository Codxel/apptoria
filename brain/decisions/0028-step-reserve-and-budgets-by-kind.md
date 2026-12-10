# 0028. A budget reserve per step and default budgets by task kind

- Status: accepted (by the Operator on 2026-12-09)
- Date: 2026-12-09
- Author: Factory (drafted in milestone 8)
- Scope: factory
- Tags: cost, budget, operator

## Context
In the first real trial the budget was checked only between steps, and a step could start with one cent left. Steps were cut in the middle, their work was discarded, and tasks ended slightly over their cap four times. One default budget for every kind of task was too low for a new project and gave no signal for a small fix.

## Decision
A step starts only when the task has at least the typical cost of that kind of step left. Otherwise the task blocks before the step and shows the exact command to add budget. Work already done is never discarded because of the budget. The typical costs are constants measured in the trial and can be overridden in the settings.

The default budget depends on the task kind: feature 8 dollars, bugfix 5, chore 5, new project 25. `--budget` on the command line wins, and the settings can change the defaults.

## Consequences
A task may block a little earlier than before, with money left that is not enough for the next step; the message says how much to add. The Operator sees fewer surprises and pays for no discarded step. The constants need review after the repeat trial.
