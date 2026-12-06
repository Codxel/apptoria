# ApptorIA

An autonomous software factory. A natural-language task goes in (GitHub issues and production errors join in phase 2); a change comes out that is specified, built with TDD, reviewed by independent agents, and merged, or a PR waiting for human approval if the change is risky.

Roadmap:

1. **Personal development tool** (now): runs locally on the Operator's machine; products are local projects published to GitHub at will.
2. **Services and software sales:** turnkey custom software of any type, in Spanish and English, with the Operator as the Client's intermediary.
3. **Self-service:** the User describes their app and receives it.

## Documentation

- [Architecture](docs/architecture.md): diagram, machines, models, stack, and evolution.
- [Chain of command](docs/chain-of-command.md): who decides what, how roles interact, and escalation.
- [Intake questionnaire](docs/intake-questionnaire.md): requirements analysis, questions, and ready plan.
- [Previews](docs/previews.md): usable mini versions during development.
- [Brain](docs/brain.md): persistent memory of decisions.
- [Task lifecycle](docs/task-lifecycle.md): states, risk, limits, and audit.
- [Build plan](docs/build-plan.md): milestones for the minimum version.
- [brain/](brain/): the factory's own brain.

## Status

Building the minimum version (step 3 of 4). Milestone 0 (foundations) is in place: the monorepo, core types and schemas, `factory.config.ts`, the SQLite task store, `factory status`, the orchestrator image, and CI. See the [build plan](docs/build-plan.md).

## Getting started

Requirements: Node 22.13 or later and pnpm 10 (`corepack enable`).

```sh
pnpm install
pnpm build
pnpm factory status        # task board (creates ~/.apptoria/factory.db on first run)
pnpm factory config        # models, budgets, and limits in use
```

To have `factory` on your path, run `pnpm link --global` inside `packages/cli`.

Configuration comes only from environment variables; see [.env.example](.env.example). The Claude Console API key goes in `ANTHROPIC_API_KEY` in your shell or keychain, never in a file in this repo. Create it with a monthly spend limit.

### Development

```sh
pnpm lint        # Biome, plus a check that rejects em dashes
pnpm typecheck   # tsc project references, including tests
pnpm test        # Vitest
docker build -t apptoria-orchestrator . && docker run --rm apptoria-orchestrator status
```

| Package | Contents |
|---|---|
| `packages/core` | Types and zod schemas (`Task`, `Spec`, `Review`, `Verdict`, `Risk`), factory config schema, runtime environment, and the `TaskStore` and `TaskQueue` ports |
| `packages/adapters` | Port implementations. Phase 1: SQLite (`node:sqlite`, no native build) |
| `packages/cli` | The `factory` command |

## Language

This repository is in US English. Client-facing content is written in Spanish or English depending on the client (see [brain/conventions.md](brain/conventions.md)).
