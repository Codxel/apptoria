# 0013. Phase 1 runs locally

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: infrastructure, execution, state, products, phase-1

## Context
Decision 0003 put phase 1 on GitHub Actions, with issues as the queue and a GitHub repo per product. In phase 1 the Operator is the only user and products are not in production yet, so the cloud adds cost and moving parts without benefit.

## Decision
The factory's code stays on GitHub (`codxel/apptoria`), but in phase 1 it runs on the Operator's machine: the `factory` CLI and a local background process, with state in SQLite. Products are local git repos in the Operator's workspace; publishing one to GitHub is optional and done with `factory publish`. Only the orchestrator merges into a product's local `main`, through the same `risk-gate` rules: low risk merges automatically, medium or high waits for `factory approve`. Previews run on `localhost`. `factory backup` copies the database, the audit log, and every product repo off the machine daily.

The orchestrator is container-ready from day one (Dockerfile, configuration through environment variables only), so phase 2 means running the same image in the cloud and switching SQLite for Postgres behind the existing interfaces.

Hosting for Client apps, GitHub issue and Sentry intake, and the notification channel are deferred to phase 2+.

## Consequences
Supersedes 0003. Amends how 0005 is enforced in phase 1 (local merge gate and `pre-merge-commit` hook instead of branch protection) and where 0008 previews run. Adds the `ProjectHost` interface (local git now, GitHub later). Details in `docs/architecture.md`.
