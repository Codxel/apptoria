# 0006. Claude models only in phase 1

- Status: accepted
- Date: 2026-12-05
- Author: Operator
- Scope: factory
- Tags: models, reviewers, costs

## Context
The video recommends reviewing security with a model from another family to avoid bias. That requires another paid account and more integration.

## Decision
In phase 1 all reviewers use Claude models: a different model from the builder's, or the same one with a clean context. No other family is integrated yet.

## Consequences
The `ReviewerProvider` interface is kept so another family can be added without a rewrite. This decision is revisited when moving to phase 2.

Amended by 0016: another family is added as an engine adapter behind `AgentRunner`, for any machine, not only reviewers.
