# 0001. The orchestrator is code; agents are steps

- Status: accepted
- Date: 2026-12-05
- Author: Operator (plan step 2)
- Scope: factory
- Tags: architecture, orchestrator

## Context
A factory must be repeatable and auditable. If an agent decides which step comes next, the path changes from one task to another.

## Decision
Sequencing, retries, limits, and risk rules are implemented in TypeScript. Agents only solve the step they are assigned and return validated JSON.

## Consequences
There is no "boss" agent orchestrating the others. Adding a machine means adding a state to the orchestrator.
