# 0012. Product Supervisor agent on Fable 5.2

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: agents, models, roles, authority, spec

## Context
Requirements analysis and spec writing were two machines on Opus 5.5. They share the same context and the same responsibility: deciding what gets built. The quality of that decision limits the value of everything downstream.

## Decision
Merge them into one machine, the Product Supervisor, with two modes: analyze (analysis and questionnaire) and plan (spec). The Supervisor runs on Claude Fable 5.2 (`claude-fable-5-2`), authorized by the Operator, with a refusal fallback to Opus 5.5. The Supervisor owns each product: scope, priorities, acceptance criteria, increments, and in-scope answers for the other agents.

Order of authority: Operator, then factory rules and orchestrator, then the Supervisor, then every other agent. A lower level never overrides a higher one.

## Consequences
The Supervisor's tools are read-only; it cannot write code, approve or merge changes, lower risk, or approve its own plan when the rules require a human. It amends decision 0002 for the spec step only. The Supervisor is the most expensive model in the factory, so its cost per task is tracked separately in `meta.json`. Details in sections 4.2 and 4.3 of `docs/architecture.md` and in `docs/chain-of-command.md`.
