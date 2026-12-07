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

Building the minimum version (step 3 of 4). Milestone 0 (foundations) is in place: the monorepo, core types and schemas, `factory.config.ts`, the SQLite task store, `factory status`, the orchestrator image, and CI. Milestone 1 adds `factory task`, `resume`, and `cancel`: analysis with questionnaires, plan approval, the builder in a worktree, and verification, running locally (see [the design](docs/design/milestone-1.md)). See the [build plan](docs/build-plan.md).

## Getting started

Requirements: Node 22.13 or later and pnpm 10. Corepack ships with Node and runs the pinned pnpm without installing it globally, so commands here are written as `corepack pnpm ...`. With `corepack enable` (optional) you can drop the `corepack` word. The CLI prints its hints the way it was started.

```sh
corepack pnpm install
corepack pnpm build
corepack pnpm factory doctor        # key, engine binary, git, and screenshots; no model call
corepack pnpm factory status        # task board (creates .apptoria/factory.db on first run)
corepack pnpm factory config        # models, budgets, and limits in use
```

Everything the factory and pnpm write stays inside this folder, in git-ignored folders (`.apptoria/`, `.pnpm-store/`, `.pnpm-cache/`, `.pnpm-state/`, `.tmp/`); see decision 0015. Run pnpm from this folder.

To have `factory` on your path, run `corepack pnpm link --global` inside `packages/cli` (optional; it writes to pnpm's global folder, outside this one).

Configuration comes from environment variables or from a local `.env` file in this folder (decision 0017). Copy [.env.example](.env.example) to `.env` and put the Claude Console API key in `ANTHROPIC_API_KEY`. `.env` is ignored by git and blocked for every agent. A variable set in your shell wins over the file. Create the key with a monthly spend limit.

### Running a task

A task goes through analysis (with questions when something is ambiguous), a plan (with your approval when the rules require it), the builder in a worktree on its own branch, and verification. In milestone 1 it stops at `reviewing` with the branch name; nothing is merged and the product's `main` never moves.

1. Dry run first, with the fake runner: no API key, no network, no cost. [examples/fake-run](examples/fake-run/README.md) has a script and the commands to create a tiny demo repo (they work in PowerShell too):

   ```sh
   APPTORIA_HOME=/tmp/apptoria-dry APPTORIA_AGENT_RUNNER=fake APPTORIA_FAKE_SCRIPT=examples/fake-run/script.json \
     corepack pnpm factory task "add a health endpoint" --repo ../demo-app
   corepack pnpm factory status
   ```

2. Then the real engines (the default: with `APPTORIA_AGENT_RUNNER` unset, each machine runs on the provider named in `factory.config.ts`, today `anthropic` for all):

   ```sh
   corepack pnpm factory task "add a health endpoint that returns status ok" --repo ../demo-app --budget 3
   ```

   Each provider in use needs its own key variable; for `anthropic` that is `ANTHROPIC_API_KEY`. It comes from your shell or from `.env` in this folder. The factory never logs or copies the key, agents cannot read `.env`, and every `ANTHROPIC_*` variable is removed before the product's lint, types, and test commands run.

Answer questions and review the plan in the terminal. With `--no-input`, or when input is not a terminal, the task parks and `corepack pnpm factory resume T-NNNN` continues it later. Without a terminal, use files instead:

```sh
corepack pnpm factory answer T-NNNN --template answers.json    # suggested options selected; edit it
corepack pnpm factory answer T-NNNN --answers answers.json     # submit, then the run continues
corepack pnpm factory plan T-NNNN --show                       # the plan and why it needs approval
corepack pnpm factory plan T-NNNN --approve                    # or --refine "<comments>" or --refine-file <path>
corepack pnpm factory status T-NNNN                            # state, spend by machine, denied tool calls, last failure
```

Files may be UTF-8 (with or without BOM) or UTF-16 LE, so files saved by Windows PowerShell work as they are. A blocked task is retried with `corepack pnpm factory resume T-NNNN`, optionally with `--instructions "<what to do>"` or `--instructions-file <path>`; `corepack pnpm factory cancel T-NNNN` removes its worktree. Exit codes: 0 parked or ready for review, 2 blocked, 3 cancelled, 1 usage or internal error. Everything the task did is in `<APPTORIA_HOME>/runs/T-NNNN/` (see [docs/task-lifecycle.md](docs/task-lifecycle.md)).

### Development

```sh
corepack pnpm lint        # Biome, plus a check that rejects em dashes
corepack pnpm typecheck   # tsc project references, including tests
corepack pnpm test        # Vitest
docker build -t apptoria-orchestrator . && docker run --rm apptoria-orchestrator status
```

| Package | Contents |
|---|---|
| `packages/core` | Types and zod schemas (`Task`, `Spec`, analysis, questionnaire, audit), factory config schema, runtime environment, the leak filter, and the ports |
| `packages/hooks` | Tool-call policies for agents (deny by default) |
| `packages/machines` | Prompts, output schemas, and validation per machine, plus `runMachine` |
| `packages/orchestrator` | The task state machine over the ports: handlers, budget, approval rules, verification, renderers |
| `packages/adapters` | Port implementations. Phase 1: SQLite (`node:sqlite`, no native build), local git, files, terminal, Claude Agent SDK, fake runner |
| `packages/cli` | The `factory` command |

## Language

This repository is in US English. Client-facing content is written in Spanish or English depending on the client (see [brain/conventions.md](brain/conventions.md)).
