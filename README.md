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

Building the minimum version (step 3 of 4). Milestone 0 (foundations) is in place: the monorepo, core types and schemas, `factory.config.ts`, the SQLite task store, `factory status`, the orchestrator image, and CI. Milestone 1 adds `factory task`, `resume`, and `cancel`: analysis with questionnaires, plan approval, the builder in a worktree, and verification, running locally (see [the design](docs/design/milestone-1.md)). Milestone 2 (current) adds four independent reviewers (security, UX, UI, code) and the approver with a fix loop back to the builder, brain tools for every agent, screenshots for UI reviews, provider-neutral engine settings, failure causes that stop non-retryable failures at once, and the non-interactive commands `answer`, `plan`, `status T-NNNN`, and `doctor` (see [the design](docs/design/milestone-2.md)). A task now stops at `risk` after approval; risk classification and merge come in milestone 4. See the [build plan](docs/build-plan.md).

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

A task goes through analysis (with questions when something is ambiguous), a plan (with your approval when the rules require it), the builder in a worktree on its own branch, verification, and review: four reviewers read the change with a clean context, and the approver either approves or sends a prioritized fix list back to the builder (up to `limits.maxApprovalRounds` rounds, then the task blocks). After approval the task stops at `risk` with the branch name; nothing is merged and the product's `main` never moves.

1. Dry run first, with the fake runner: no API key, no network, no cost. [examples/fake-run](examples/fake-run/README.md) has a script and the commands to create a tiny demo repo. In PowerShell:

   ```powershell
   $env:APPTORIA_HOME = ".apptoria\dry-run"
   $env:APPTORIA_AGENT_RUNNER = "fake"
   $env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/script.json"
   corepack pnpm factory task "add a health endpoint" --repo .apptoria/dry-run/projects/demo-app
   corepack pnpm factory status T-0001
   Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
   ```

   It ends with `T-0001 is risk: Approved in round 1. ...`.

2. Then the planted-flaw smoke ([examples/planted-flaw](examples/planted-flaw/README.md)): a scripted builder commits an SQL injection, and real reviewers, the approver, and the builder find and fix it. It costs at most the task budget.

3. Then fully real tasks (the default: with `APPTORIA_AGENT_RUNNER` unset, each machine runs on the provider named in `factory.config.ts`, today `anthropic` for all). Test apps can live anywhere, for example in a `testing-ground` folder next to this one:

   ```powershell
   corepack pnpm factory task "add a health endpoint that returns status ok" --repo ..\testing-ground\demo-app --budget 5
   ```

   Each provider in use needs its own key variable; for `anthropic` that is `ANTHROPIC_API_KEY`. It comes from your shell or from `.env` in this folder. The factory never logs or copies the key, agents cannot read `.env`, and every `ANTHROPIC_*` variable is removed before the product's lint, types, and test commands run.

Answer questions and review the plan in the terminal. With `--no-input`, or when input is not a terminal, the task parks and `corepack pnpm factory resume T-NNNN` continues it later. Without a terminal, use files instead:

```sh
corepack pnpm factory answer T-NNNN --template answers.json    # suggested options selected; edit it
corepack pnpm factory answer T-NNNN --answers answers.json     # submit, then the run continues
corepack pnpm factory plan T-NNNN --show                       # the plan and why it needs approval
corepack pnpm factory plan T-NNNN --approve                    # or --refine "<comments>" or --refine-file <path>
corepack pnpm factory status T-NNNN                            # state, spend, reviews, verdict, backlog, denials, last failure
```

Files may be UTF-8 (with or without BOM) or UTF-16 LE, so files saved by Windows PowerShell work as they are. A blocked task is retried with `corepack pnpm factory resume T-NNNN`, optionally with `--instructions "<what to do>"` or `--instructions-file <path>`; `corepack pnpm factory cancel T-NNNN` removes its worktree. A failure that a retry cannot fix (for example a tool the engine refused) is not retried; after the same one twice, `resume` needs `--force`. Exit codes: 0 parked or ready for review, 2 blocked, 3 cancelled, 1 usage or internal error. Everything the task did is in `<APPTORIA_HOME>/runs/T-NNNN/` (see [docs/task-lifecycle.md](docs/task-lifecycle.md)).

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
| `packages/brain-mcp` | Read-only brain tools for agents (`brain_search`, `brain_read`) |
| `packages/machines` | Prompts, output schemas, and validation per machine, plus `runMachine` |
| `packages/orchestrator` | The task state machine over the ports: handlers, budget, approval rules, verification, renderers |
| `packages/adapters` | Port implementations. Phase 1: SQLite (`node:sqlite`, no native build), local git, files, terminal, the engine registry with the Claude Agent SDK engine, screenshots with the optional `playwright-core`, fake runner |
| `packages/cli` | The `factory` command |

## Language

This repository is in US English. Client-facing content is written in Spanish or English depending on the client (see [brain/conventions.md](brain/conventions.md)).
