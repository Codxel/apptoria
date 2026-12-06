# 0005. Final risk is the maximum of rules and model

- Status: accepted (enforcement in phase 1 amended by 0013)
- Date: 2026-12-05
- Author: Operator (plan step 2)
- Scope: factory
- Tags: risk, security, merge

## Context
If a model misclassifies a database change as trivial and it merges on its own, a Client's app can go down.

## Decision
Deterministic rules based on paths and size, plus an Opus 5.5 classifier. The highest level wins. The result is posted as the required `risk-gate` check in `main`'s branch protection.

## Consequences
The model can raise the risk but never lower it. No agent can merge a medium- or high-risk change without human approval.
