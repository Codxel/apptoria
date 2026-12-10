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
- [Operations](docs/operations.md): the background runner, logs, updating, spend, backup and restore, removing old task records, publishing, autostart, and the automatic merge with its hooks.
- [Build plan](docs/build-plan.md): milestones for the minimum version.
- [brain/](brain/): the factory's own brain.

## Status

Building the minimum version (step 3 of 4). Milestone 0 (foundations) is in place: the monorepo, core types and schemas, `factory.config.ts`, the SQLite task store, `apptoria status`, the orchestrator image, and CI. Milestone 1 adds `apptoria task`, `resume`, and `cancel`: analysis with questionnaires, plan approval, the builder in a worktree, and verification, running locally (see [the design](docs/design/milestone-1.md)). Milestone 2 adds four independent reviewers (security, UX, UI, code) and the approver with a fix loop back to the builder, brain tools for every agent, screenshots for UI reviews, provider-neutral engine settings, failure causes that stop non-retryable failures at once, and the non-interactive commands `answer`, `plan`, `status T-NNNN`, and `doctor` (see [the design](docs/design/milestone-2.md)). Milestone 3 adds a background runner that runs up to three tasks in parallel and keeps going when the terminal closes, tasks that survive a restart, the Operator's decisions (`review`, `approve` with a local merge, `reject`), spend tracking with `apptoria cost` and a daily cap, daily backups with restore, and `apptoria publish` to push a product to GitHub on demand (see [the design](docs/design/milestone-3.md) and [operations](docs/operations.md)). Milestone 4 adds risk classification after approval (code rules first, then a classifier machine; the highest level wins), the automatic merge of a low-risk change into the product's local default branch (never pushed), `review`, `approve`, and `reject` for everything else, and merge hooks in every product repo that refuse a hand merge of an unchecked task branch (see [the design](docs/design/milestone-4.md)). Milestone 5 adds learning: failure records with a class set by code, a brain writer after each merge that records what a task settled (project lessons and glossary terms on their own, decisions after your approval with `apptoria brain approve`), `apptoria failures` for the factory's own defects, the `web` stack profile with `apptoria new`, and the intake channel port for phase 2 (see [the design](docs/design/milestone-5.md)). Milestone 6 adds local previews: a task with previews on gets a usable preview of each verified increment, served on `localhost` by the background runner from its own worktree pinned at that commit, with a "what to test" note, `apptoria preview` to list, open, stop, and comment on them, and feedback that goes into the next analysis of the same task (see [the design](docs/design/milestone-6.md) and [previews](docs/previews.md)). Milestone 7 (current) adds file turns and syncing at merge time: tasks of one product whose plans name the same files take turns (the waiting one uses no slot and spends nothing, and starts from the updated default branch), `apptoria turn` to see the line and skip a turn, and a change whose default branch moved is synced with it, verified again, and checked by the risk gate for the new head instead of waiting for you; `package.json` is combined by keys and the lockfile regenerated (see [the design](docs/design/milestone-7.md) and [operations](docs/operations.md#13-file-turns-and-syncing)). See the [build plan](docs/build-plan.md).

## Getting started

Requirements: Node 22.13 or later and pnpm 10. Corepack ships with Node and runs the pinned pnpm without installing it globally, so commands here are written as `corepack pnpm ...`. With `corepack enable` (optional) you can drop the `corepack` word. The CLI prints its hints the way it was started.

```sh
corepack pnpm install
corepack pnpm build
corepack pnpm apptoria doctor        # key, engine binary, git, and screenshots; no model call
corepack pnpm apptoria status        # task board (creates .apptoria/factory.db on first run)
corepack pnpm apptoria config        # models, budgets, and limits in use
corepack pnpm apptoria help          # every command and its options
```

Everything the factory and pnpm write stays inside this folder, in git-ignored folders (`.apptoria/`, `.pnpm-store/`, `.pnpm-cache/`, `.pnpm-state/`, `.tmp/`); see decision 0015. Run pnpm from this folder.

To have `apptoria` on your path (the old name `factory` is linked too, for now), run `corepack pnpm link --global` inside `packages/cli` (optional; it writes to pnpm's global folder, outside this one).

Configuration comes from environment variables or from a local `.env` file in this folder (decision 0017). Copy [.env.example](.env.example) to `.env` and put the Claude Console API key in `ANTHROPIC_API_KEY`. `.env` is ignored by git and blocked for every agent. A variable set in your shell wins over the file. Create the key with a monthly spend limit. Optional settings there include `APPTORIA_DAILY_BUDGET_USD` (the factory's spend cap per day), `APPTORIA_BACKUP_DIR` (an off-machine folder for backups), `APPTORIA_AUTO_MERGE` (`off` keeps every change waiting for `apptoria approve`), `APPTORIA_LEARNING` (`off` skips the learning step), `APPTORIA_PREVIEWS` (`off` records and starts no preview), `APPTORIA_TURNS` (`off`: every approved plan builds at once), `APPTORIA_SYNC` (`off`: a change whose default branch moved waits for `apptoria approve`), and `GITHUB_TOKEN` (only for `apptoria publish`).

### Running a task

A task goes through analysis (with questions when something is ambiguous), a plan (with your approval when the rules require it), the builder in a worktree on its own branch, verification, and review: four reviewers read the change with a clean context, and the approver either approves or sends a prioritized fix list back to the builder (up to `limits.maxApprovalRounds` rounds, then the task blocks). After approval the factory classifies the risk of the change. A low-risk change (copy, styles, or UI only, by the rules and the model) whose branch is up to date with the default branch is merged into the product's local default branch on its own, with a merge commit (nothing is pushed). When the default branch moved meanwhile, the change is synced with it and verified again first. Two tasks of one product whose plans name the same files take turns: the second waits, without a slot, until the first merges. Anything else stops at `human_review` with its level, the reason, and the branch name, and waits for you: `apptoria review T-NNNN` shows the change and its risk, `apptoria approve T-NNNN` merges it at any level, and `apptoria reject T-NNNN --comments "..."` sends it back to the builder. Migrations, schema, authentication, payments, and infrastructure are always high risk and always wait for you. `apptoria task ... --no-auto-merge` keeps one task waiting too; [docs/operations.md](docs/operations.md#8-automatic-merge-and-the-merge-hooks) has the other switches.

1. Dry run first, with the fake runner: no API key, no network, no cost. [examples/fake-run](examples/fake-run/README.md) has a script and the commands to create a tiny demo repo. In PowerShell:

   ```powershell
   $env:APPTORIA_HOME = ".apptoria\dry-run"
   $env:APPTORIA_AGENT_RUNNER = "fake"
   $env:APPTORIA_FAKE_SCRIPT = "examples/fake-run/script.json"
   corepack pnpm apptoria task "add a health endpoint" --repo .apptoria/dry-run/projects/demo-app
   corepack pnpm apptoria status T-0001
   Remove-Item Env:APPTORIA_HOME, Env:APPTORIA_AGENT_RUNNER, Env:APPTORIA_FAKE_SCRIPT
   ```

   It ends with `T-0001 is human_review: Risk medium: The change touches a file outside copy, styles, UI, assets, and tests: src/health.mjs. ...` (a backend file is never merged on its own). Then `corepack pnpm apptoria review T-0001` and `corepack pnpm apptoria approve T-0001` (before removing the variables) merge it into the demo repo's `main` and end with the task `done`. [The risk walkthrough](examples/fake-run/README.md#risk-a-copy-change-merges-on-its-own-a-schema-change-waits-for-you) shows the other side: a copy change that merges on its own and a schema change that waits for you.

   [The learning walkthrough](examples/fake-run/README.md#learning-a-decision-settled-in-one-task-is-not-asked-again) shows learning: a decision settled in one task is approved and the next task does not ask again.

2. Then the [planted-flaw smoke](examples/fake-run/README.md#planted-flaw-real-reviewers-find-and-fix-an-injection-needs-the-api-key): a scripted builder commits an SQL injection, and real reviewers, the approver, and the builder find and fix it. It costs at most the task budget.

3. Then fully real tasks (the default: with `APPTORIA_AGENT_RUNNER` unset, each machine runs on the provider named in `factory.config.ts`, today `anthropic` for all). Test apps can live anywhere, for example in a `testing-ground` folder next to this one:

   ```powershell
   corepack pnpm apptoria task "add a health endpoint that returns status ok" --repo ..\testing-ground\demo-app --budget 5
   ```

   Each provider in use needs its own key variable; for `anthropic` that is `ANTHROPIC_API_KEY`. It comes from your shell or from `.env` in this folder. The factory never logs or copies the key, agents cannot read `.env`, and every `ANTHROPIC_*` variable is removed before the product's lint, types, and test commands run.

Answer questions and review the plan in the terminal. With `--no-input`, or when input is not a terminal, the task parks and `corepack pnpm apptoria resume T-NNNN` continues it later. Without a terminal, use files instead:

```sh
corepack pnpm apptoria answer T-NNNN --template answers.json    # one "answer" per question: a letter, empty, or your words
corepack pnpm apptoria answer T-NNNN --answers answers.json     # submit, then the run continues
corepack pnpm apptoria plan T-NNNN --show                       # the plan and why it needs approval
corepack pnpm apptoria plan T-NNNN --approve                    # or --refine "<comments>" or --refine-file <path>
corepack pnpm apptoria status T-NNNN                            # state, spend, reviews, verdict, backlog, denials, last failure
```

Files may be UTF-8 (with or without BOM) or UTF-16 LE, so files saved by Windows PowerShell work as they are. A blocked task is retried with `corepack pnpm apptoria resume T-NNNN`, optionally with `--instructions "<what to do>"` or `--instructions-file <path>`; `corepack pnpm apptoria cancel T-NNNN` removes its worktree. A failure that a retry cannot fix (for example a tool the engine refused) is not retried; after the same one twice, `resume` needs `--force`. Exit codes: 0 handed to the runner, parked, or ready for review, 2 blocked, 3 cancelled, 1 usage or internal error (`apptoria help` lists the codes of the other commands). Everything the task did is in `<APPTORIA_HOME>/runs/T-NNNN/` (see [docs/task-lifecycle.md](docs/task-lifecycle.md)).

### The background runner and the daily commands

Start the runner once and tasks keep running while the terminal is closed, up to three at once (details in [docs/operations.md](docs/operations.md); a key-free walkthrough in [the runner section of examples/fake-run](examples/fake-run/README.md#runner-three-tasks-two-products-the-terminal-closed)):

```sh
corepack pnpm apptoria runner start                  # background runner; survives closing the terminal
corepack pnpm apptoria task "<text>" --repo <path>   # queued for the runner, returns at once
corepack pnpm apptoria status                        # runner, today's spend, last backup, what waits for you
corepack pnpm apptoria runner status                 # slots, running tasks, queue (exit 4 if not running)
corepack pnpm apptoria runner logs --notices         # what happened, newest last (--task T-NNNN for one task)
corepack pnpm apptoria review T-NNNN                 # the change, its reviews, the verdicts, and its risk
corepack pnpm apptoria approve T-NNNN                # merge into the local default branch at any risk (syncs first if it moved); nothing is pushed
corepack pnpm apptoria turn                          # tasks waiting for a turn on files another task holds, and who holds them
corepack pnpm apptoria turn T-NNNN --skip            # start a waiting task now, before its turn
corepack pnpm apptoria reject T-NNNN --comments "<what to change>"
corepack pnpm apptoria cost                          # spend today, this week, this month, all time
corepack pnpm apptoria resume T-NNNN --add-budget 3  # raise a blocked task's budget and continue
corepack pnpm apptoria resume T-NNNN --reduce-scope "<what to leave out>"  # make a blocked task's approved plan smaller, then continue
corepack pnpm apptoria backup                        # database, run folders, and product repos (also daily)
corepack pnpm apptoria prune T-0001 T-0007          # list finished tasks to remove; --yes backs up first, then removes them
corepack pnpm apptoria projects                      # products, remotes, last publication
corepack pnpm apptoria publish <project> --dry-run   # what would be pushed to GitHub; then without --dry-run
corepack pnpm apptoria hooks status                  # the merge hooks of each product repo
corepack pnpm apptoria brain list                    # brain entries the learning step proposed that wait for you
corepack pnpm apptoria brain approve T-NNNN          # record them in the product's brain (a local merge; nothing is pushed)
corepack pnpm apptoria failures                      # the factory's own defects, grouped; nothing is sent anywhere
corepack pnpm apptoria new <project> --stack web     # a new product repo from the web template brain
corepack pnpm apptoria preview                       # local previews of verified increments, served by the runner
corepack pnpm apptoria preview T-NNNN --open P2      # open one in the browser (a stopped one starts again first)
corepack pnpm apptoria preview T-NNNN --feedback "<text>"   # a comment for the next analysis of the task
corepack pnpm apptoria runner stop                   # finish the steps in flight, then stop
```

With a runner running, `task`, `resume`, `answer`, `plan`, `approve`, and `reject` hand the run to it; `--foreground` keeps a run in the terminal, and with no runner they run in the terminal as before. Questions, plan approval, and every change that is not low risk always wait for you; a low-risk change is merged locally in the runner. A task waiting for its turn takes no slot either ([a key-free walkthrough of turns and syncing](examples/fake-run/README.md#turns-two-tasks-on-one-file-take-turns-a-skipped-turn-is-synced-and-two-dependency-changes-both-land)). Previews are served only while the runner runs: stopping it stops them, and nothing restarts on its own ([a key-free walkthrough](examples/fake-run/README.md#preview-three-previews-of-a-three-increment-task-and-a-comment-that-reaches-the-analysis)). Nothing reaches GitHub until you run `apptoria publish`.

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
| `packages/cli` | The `apptoria` command (alias `factory` for now) |

## Language

This repository is in US English. Client-facing content is written in Spanish or English depending on the client (see [brain/conventions.md](brain/conventions.md)).
