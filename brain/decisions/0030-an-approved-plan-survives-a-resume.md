# 0030. An approved plan survives a resume, and finished work is never discarded

- Status: accepted (by the Operator on 2026-12-10)
- Date: 2026-12-10
- Author: Factory (drafted during the repeat trial of milestone 8)
- Scope: factory
- Tags: plan, budget, resume, operator

## Context
In the repeat trial a task stopped before its second part because its budget reserve did not fit. The Operator added budget and the task went on from the same point: no new analysis, no new plan, and the first part was kept. The Operator confirmed this is the rule, and added what is still missing: a way to make the plan smaller at that moment.

## Decision
When a task is resumed, with or without extra budget, its approved plan stays exactly as it was. The factory does not analyze or plan again on a resume, and it never rebuilds a part that was already built and verified.

Only the Operator can change the plan of a stopped task, and only to reduce its scope: drop parts that are not built yet, or criteria that belong only to those parts. Everything already built and verified stays in the task branch and stays in the plan. A reduced plan is recorded as a new plan version with the Operator's reason.

Adding scope to a stopped task is not a resume: it goes through preview feedback or a new task.

## Consequences
A resume costs nothing by itself and is predictable. The first half of this decision is how the factory already works since milestone 8 (the budget reserve blocks before a step and loses no work). The second half needs a command, planned as `apptoria resume T-NNNN --reduce-scope "<what to leave out>"`: a bounded plan adjustment that may only remove or shrink parts not built, checked in code so built parts cannot change. Until it exists, the Operator can finish a stopped task as planned or cancel it.

## Built
The command exists since the follow-up of the repeat trial: `apptoria resume T-NNNN --reduce-scope "<text>"`, alone or with `--add-budget`. One bounded supervisor call (mode `reduce`) proposes the smaller plan, and code refuses it unless the built parts are unchanged, the other parts are only dropped or shrunk, and nothing is added (one retry, then the command fails and the task stays as it was). The result is the next plan version with the Operator's words, approved by that request, and the task resumes as a normal resume does. See `docs/operations.md`, section 4.
