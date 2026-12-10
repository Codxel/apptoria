# 0029. Automatic previews by plan size

- Status: accepted (by the Operator on 2026-12-09)
- Date: 2026-12-09
- Author: Factory (drafted in milestone 8)
- Scope: factory
- Tags: previews, operator, plan

## Context
Decisions 0008 and 0025 made previews optional: on for new projects, off for everything else unless the requester asked. In the first real trial the Operator wanted to see features before merging and had to ask each time. A preview for every task by default was rejected by the Operator: the number of previews should follow the size of the work.

## Decision
The default preview mode is `auto`. For a task that changes the user interface, the factory shows a preview after every second part of the plan (parts 2, 4, 6, and so on) and one when the last part is done. A task of one or two parts gets one preview, at the end. A task with no user interface gets none. An intermediate preview needs a usable increment; when the part is not usable, the preview moves to the next usable part.

The requester can still choose another mode for a task with `--previews`, a product can set its own default, and previews can be turned off for the whole factory.

## Consequences
Every task with screens now pauses at least once for the Operator, so "no intervention" is measured without counting previews. Preview feedback is cheaper than before because it goes through a bounded plan adjustment first (milestone 8 design, item 20). The cadence is a rule in code with tests, not a model decision.
