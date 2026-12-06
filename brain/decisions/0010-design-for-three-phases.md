# 0010. Design for all 3 phases, build incrementally

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: architecture, evolution, principle

## Context
The factory starts as a personal tool (phase 1), moves to services with the Operator as the Client's intermediary (phase 2), and ends in self-service (phase 3). A design built only for the current phase would force major redesigns later.

## Decision
Every piece is designed with all three phases in mind, but only what the current phase needs gets built. No decision may close the door on a later phase. External dependencies sit behind interfaces, data carries `tenantId` and `projectId`, artifacts carry `audience`, and people are referred to by role.

## Consequences
Every milestone in the plan closes with the question "does this force a redesign in phase 2 or 3?". A proposal that answers "yes" is fixed before moving on. Details in section 8.1 of `docs/architecture.md`.
