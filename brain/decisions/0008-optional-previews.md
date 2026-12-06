# 0008. Optional previews during development

- Status: accepted (local previews in phase 1, per 0013)
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: previews, deployment, feedback

## Context
Seeing a usable mini version of the app during the build catches misunderstandings before it's finished and builds the Client's trust.

## Decision
The plan is split into usable increments. The factory can publish a preview of each verified increment, from the task's branch and with sample data. It is optional and the requester chooses the frequency: `off`, `per_milestone`, `every_n_tasks`, `daily`, or `on_demand`.

## Consequences
Previews never come from `main` or use real data, are protected, and are deleted on merge or after 14 days. Their feedback goes back to the task as "keep refining". Details in `docs/previews.md`.
