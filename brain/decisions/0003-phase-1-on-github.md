# 0003. Phase 1 runs entirely on GitHub

- Status: superseded by 0013
- Date: 2026-12-05
- Author: Operator (plan step 2)
- Scope: factory
- Tags: infrastructure, state

## Context
In phase 1 there is a single user. Maintaining servers, a database, and a dashboard adds no value yet.

## Decision
Each task is a GitHub Actions run. State is labels on the task's issue. Audit data is kept as Actions artifacts and comments.

## Consequences
6-hour limit per task. In phase 2, Postgres and own workers or Managed Agents are added; the `Task` type already includes `tenantId` and `projectId` to avoid a rewrite.
