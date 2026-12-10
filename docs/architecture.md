# ApptorIA factory architecture

Version 0.2, December 6, 2026. Status: proposal for Operator review.

## 1. What it is and what problem it solves

ApptorIA is an autonomous software factory. Work enters through a single entry point (a natural-language task; GitHub issues and production errors join in phase 2), moves through a chain of machines (code steps, AI agents, and human approvals), and comes out as a tested, reviewed, and deployed change. The goal is for the founder to stop being the bottleneck: they only step in when a change is risky enough to deserve it.

The whole architecture rests on two conditions every factory must meet:

1. **Repeatable.** The same kind of task always follows the same path. The path is written in code (the orchestrator), not left to the model's judgment.
2. **Auditable.** Every step leaves a trace: what went in, what came out, which model did it, what it cost, and why each decision was made. When something fails, you know which machine failed.

And on a third piece that makes it work over time: the **brain**, the persistent memory of decisions that every agent consults before acting (see [brain.md](brain.md)).

## 2. Design principles

| Principle | What it means in practice |
|---|---|
| The orchestrator is code, agents are steps | Sequencing, retries, limits, and risk rules live in TypeScript. Agents decide *how* to do a step, never *which step comes next*. |
| Every agent has a contract | Defined input, JSON output validated against a schema, a success criterion, and a maximum budget. Invalid output is a failed step, not text to be interpreted. |
| Clean context for review | Reviewers never see the builder's conversation. They only see the spec, the diff, the brain, and test results, so they don't inherit its biases. |
| Critical rules are enforced in code | Agent SDK hooks and the orchestrator's merge gate (`risk-gate`) block what an agent must not do, even if the agent "wants" to. Once a product lives on GitHub (phase 2+), branch protection adds a second lock. |
| Ask before building | Ambiguity is cleared up with a questionnaire before the expensive work starts. Anything resolved with the brain is stated explicitly in the internal plan; sources are never shown to Clients or phase 3 Users. |
| Show usable progress | Optional previews during the build, at a frequency the requester chooses. |
| Local first in phase 1 | The factory's code lives on GitHub, but in phase 1 it runs on the Operator's machine, and products are local projects that the Operator pushes to GitHub whenever they choose. |
| One task, one branch, one worktree | Tasks run in parallel without stepping on each other. Each has its own ID, its own `factory/<id>` branch, and its own log. |
| Design for all 3 phases, build incrementally | Every piece is designed with all three phases in mind (personal tool, services with the Operator as intermediary, self-service), but only what the current phase needs gets built. No decision may close the door on a later phase. See section 8.1. |

## 3. Overview

```mermaid
flowchart TD
    subgraph Intake["1. Single intake"]
        A1[Natural-language task<br/>factory CLI]
        A2[GitHub issue<br/>phase 2+]
        A3[Production error<br/>Sentry, phase 2+]
    end

    A1 & A2 & A3 --> N["Normalizer (code + Haiku 5.5)<br/>creates a Task with id, kind, and target project"]
    N --> Q[(Task queue<br/>Phase 1: local SQLite<br/>Phase 2+: Postgres)]

    Q --> S["Product Supervisor (Fable 5.2)<br/>analyze mode, then plan mode<br/>consults brain and standards"]
    B[(Brain<br/>decisions, architecture,<br/>conventions, persona)] -.consults.-> S

    S --> AMB{Ambiguous points?}
    AMB -- yes --> CQ[Questionnaire to requester]
    CQ --> RESP[Answers] --> S
    AMB -- no --> PL["Ready plan: spec.md<br/>with the source of each decision<br/>and usable increments"]

    PL --> GS{Plan needs<br/>human approval?}
    GS -- "yes (new project,<br/>scope change)" --> HS{Human}
    HS -- approves --> BU
    HS -- "keep refining" --> S
    GS -- no --> BU

    BU["Builder (Opus 5.5) in its own worktree and branch<br/>TDD: red test, code, green test"]
    B -.consults.-> BU
    BU --> CI["Deterministic verification (code)<br/>lint, types, tests, build, coverage,<br/>secret and dependency scanning"]
    CI -- fails --> BU

    CI -- "passes, usable increment" --> PVQ{Preview due?}
    PVQ -- yes --> PV["Preview (code checks, no model review)<br/>local URL from its own worktree pinned at the commit,<br/>served by the runner + what to test"]
    PV -.feedback.-> S
    PVQ & PV --> BU2[Next increment or done]
    BU2 -- increments left --> BU
    BU2 -- done --> R{{"Parallel reviewers, clean context"}}
    R --> R1["Security<br/>Opus 5.5 + another model family (optional)"]
    R --> R2["UX<br/>Sonnet 5.5"]
    R --> R3["UI<br/>Opus 5.5 with Playwright screenshots"]
    R --> R4["Code and architecture<br/>Sonnet 5.5"]
    B -.consults.-> R1 & R2 & R3 & R4

    R1 & R2 & R3 & R4 --> AP["Approver (Opus 5.5)<br/>consolidates findings"]
    AP -- "changes requested<br/>(max 3 rounds)" --> BU
    AP -- approved --> RC["Risk classifier<br/>code rules + Opus 5.5<br/>highest level wins"]

    RC -- low --> AM["Auto-merge into the project's<br/>local main after green checks"]
    RC -- "medium / high" --> HP["Review request to the Operator<br/>apptoria review T-NNNN"]
    HP -- approves --> M[Merge into local main]
    AM --> M
    M --> D["Phase 1: Operator pushes to GitHub at will<br/>Phase 2+: PR and deploy"]
    M --> BW["Brain writer (Sonnet 5.5)<br/>records new decisions"]
    BW --> B

    AP -- "3 rounds without approval" --> ESC[Escalate to human<br/>task blocked]

    L[(Audit log<br/>events, costs, outputs)] -.every step writes.-> L
```

## 4. The machines

There are three kinds of step, as in the video: **code** (deterministic), **agent** (reasons), and **human** (approves). The table summarizes each machine and its contract.

| # | Machine | Kind | Provider | Model | Input | Output (validated) | Success criterion |
|---|---|---|---|---|---|---|---|
| 1 | Normalizer | Code + agent | anthropic | Haiku 5.5 | CLI text (phase 1); issue or Sentry event (phase 2+) | `Task` (id, kind, repo, priority, clean description, attachments) | Valid schema; duplicate tasks detected and merged |
| 2 | Product Supervisor | Agent | anthropic | Fable 5.2 | `Task` + brain + standards + repo code (read-only) + previous answers and feedback | **Analyze mode:** `analysis.json` (each point with its source: user, brain with path, standard, or question) and `questionnaire.json`. **Plan mode:** `spec.md` with the chosen stack, goal, scope, out of scope, verifiable acceptance criteria, usable increments, and affected files; `plan.internal.md` adds the sources table, which the Client never sees | No point without a source; only asks what changes what gets built; every criterion is checkable by a test or a screenshot; does not contradict the brain. See [intake-questionnaire.md](intake-questionnaire.md) and section 4.2 |
| 2b | Requester answers | Human | None | None | Questionnaire | `answers.json` | May leave questions unanswered and accept the suggestion |
| 3 | Builder | Agent | anthropic | Opus 5.5 | `spec.md` + brain + worktree | Commits on `factory/<id>`, new tests, `build-report.json` | All tests pass; every acceptance criterion has at least one test |
| 4 | Verification | Code | None | None | Branch | `ci-report.json` | Lint, types, tests, build, minimum coverage, no secrets, no known vulnerable dependencies |
| 4b | Preview publisher (optional) | Code + agent (`previewNote`) | anthropic | Sonnet 5.5 for the note | Verified increment + `PreviewConfig` | Local URL served by the background runner (phase 1) or protected URL (phase 2+), `what-to-test.md` | Its own git worktree pinned at the verified commit, never the task worktree or `main`; code checks (secret files and values, scrubbed environment, loopback only) instead of a model review in phase 1; the product's sample data, never real data. See [previews.md](previews.md) |
| 5a | Security reviewer | Agent | anthropic | Opus 5.5 (optionally another family) | Diff + spec + brain (security section) | `review.json` with findings (severity, file, line, suggested fix) | No open critical or high findings |
| 5b | UX reviewer | Agent | anthropic | Sonnet 5.5 | Spec + described flow + screenshots + client persona from the brain | `review.json` | Flow is understandable for the persona, minimal steps, copy in the right language |
| 5c | UI reviewer | Agent | anthropic | Opus 5.5 (vision) | Playwright screenshots on mobile and desktop + visual guide from the brain | `review.json` | Visual consistency, basic accessibility, nothing broken on screen |
| 5d | Code reviewer | Agent | anthropic | Sonnet 5.5 | Diff + brain conventions | `review.json` | Follows architecture and conventions, no obvious duplication |
| 6 | Approver | Agent | anthropic | Opus 5.5 | The four `review.json` + `ci-report.json` + spec | `verdict.json`: `approve` or `changes_requested` with a prioritized list | Decides based on the findings, not on its own opinion of the code |
| 7 | Risk classifier | Code + agent | anthropic | Rules + Opus 5.5 | Diff, touched paths, spec | `risk.json`: `low`, `medium`, or `high` with reasons | Final level is the maximum of rules and model; the model can never lower what the rules raise |
| 8 | Merge | Code / human | None | None | Task branch + `risk.json` | Merge into the project's local `main` (phase 1) or a PR (phase 2+) | Green checks; Operator approval if risk is not low |
| 9 | Brain writer | Agent | anthropic | Sonnet 5.5 | `07-learning/input.json` (request, answers, review findings, the merged patch, guidance failure records, related entries) + the two read-only brain tools | Proposed decisions, lessons, glossary terms, and conventions with evidence (structured output); it writes no file. Code renders them and commits a brain change on `factory/brain/T-NNNN`, merged through the `brain-gate` | Runs only when the task has something to learn from; proposes only what is new; lessons and glossary terms of a product apply on their own, decisions and conventions wait for the Operator; never rewrites history. Requirements: structured output, tool hooks, MCP tools; $0.50 cap, 12 turns |

### 4.1 Why these models

Reference prices as of December 5, 2026, per million input / output tokens: Opus 5.5 $4 / $20, Sonnet 5.5 $2 / $10, Haiku 5.5 $0.10 / $0.50, Fable 5.2 $8 / $40.

- **Fable 5.2** for the Product Supervisor, authorized by the Operator. It is Anthropic's most capable widely released model, and the Supervisor's analysis and spec decide whether everything downstream is worth building. It is the most expensive model in the factory, but it runs once per task (plus questionnaire rounds), not in loops. A refusal fallback to Opus 5.5 is configured so a task never stalls. Fable 5.2 requires the API organization to keep 30-day data retention (it is not available under zero data retention), which is the default for a new Console account.
- **Opus 5.5** is the default wherever a mistake is expensive: builder, approver, risk classifier, security, and UI (for its vision). It is cheaper than Opus 5 and has a 1M context window.
- **Sonnet 5.5** for reviews that follow written rules (code, UX) and for the brain writer. It costs half as much and is a different model from the builder, which reduces the "reviewing yourself" bias the video mentions.
- **Haiku 5.5** to normalize and classify intake: nearly free, and the task is simple.
- **Another model family** (for example, an OpenAI or Google model) as a second security reviewer. The video recommends it to avoid family bias. It was first designed as an optional reviewer adapter; decision 0016 replaced that with engines selected per machine in the config, so any machine can move to another family. Decided: not used in phase 1 (section 9).

Each machine's provider and model live in `factory.config.ts`, not in the machine's code, so they can change without touching anything else. Decision 0016 makes the factory provider-independent: every machine names a `provider` (today `anthropic` for all, the only registered engine) and an optional fallback on any provider; each engine declares its capabilities, and the factory refuses to start when a machine is assigned to an engine that cannot run it. A second family is added by registering another engine, not by changing a machine.

### 4.2 The Product Supervisor

The Supervisor is the agent that owns each product in the factory. There is one Supervisor role per product (project), loaded with that product's brain, so it carries the product's context from task to task.

**Two modes, one machine:**

| Mode | When | What it does |
|---|---|---|
| Analyze | A new task arrives, or answers or feedback come back | Breaks the requirement into points, resolves each with a source, and writes the questionnaire for whatever is still ambiguous |
| Plan | No ambiguous points remain | Writes the spec: stack (with its reason), scope, acceptance criteria, and usable increments, in the internal and client versions |

**What the Supervisor decides (within the rules):**

- The product's scope, priorities, and acceptance criteria.
- How a plan is split into usable increments and in what order.
- Answers to scope questions raised by the builder or reviewers during a task, without restarting the questionnaire, as long as the answer is already covered by the approved plan or the brain.
- Whether reviewer findings that change scope are in or out of the current task (out-of-scope items become new tasks in the product backlog).
- What a task settled for the product brain is proposed by the brain writer after the merge and written by code; decisions wait for the Operator's approval (decision 0023).

**What the Supervisor cannot do:**

- Override the Operator, the orchestrator's sequence, or any factory rule (hooks, branch protection, `risk-gate`, `security.md`).
- Approve its own plan when the rules require human approval, approve or merge changes, or lower a risk level.
- Write code or edit the repo; its tools are read-only.

### 4.3 Authority and where the orchestrator lives

The full chain of command, with diagrams of each role's functions, interactions, and escalation paths, is in [chain-of-command.md](chain-of-command.md).

Order of authority, from highest to lowest. A lower level can never override a higher one:

| Level | Who | What it controls |
|---|---|---|
| 1 | **Operator** (human) | Everything: approves plans, risky merges, and brain decisions; can stop, cancel, or redirect any task |
| 2 | **Factory rules** (code and configuration) | Hooks, the `risk-gate` merge gate (plus branch protection once on GitHub), `brain/security.md`, budgets and limits. They hold even if every agent is wrong |
| 2 | **Orchestrator** (code) | The sequence of machines, retries, loop limits, concurrency, and state transitions. It enforces the rules and is the only thing that starts machines |
| 3 | **Product Supervisor** (Fable 5.2) | The product: scope, priorities, acceptance criteria, and in-scope answers for the other agents |
| 4 | Other agents | Builder, reviewers, approver, risk classifier, brain writer: each one solves its step under the Supervisor's spec and the rules above |

The **orchestrator is not an agent**: it is TypeScript code in `packages/orchestrator`. It appears in the overview diagram as the arrows and decisions between machines, not as a box, because it is what moves a task from one machine to the next. Where it runs:

| Phase | Where the orchestrator runs |
|---|---|
| 1 | On the Operator's machine: `apptoria runner start` starts a local background runner that runs tasks in parallel, each in its own worker process under a heartbeated lease, and keeps running when the terminal closes (decision 0019). Terminal commands hand runs to it, or run in the foreground when no runner runs. Task state lives in a local SQLite database, so a task can stop and resume (for example while waiting for questionnaire answers or after a restart) |
| 2 | A long-running service (container worker) that reads the task queue in Postgres and starts machines, using the same code behind the `Runner` and `TaskQueue` interfaces |
| 3 | The same service, scaled horizontally, with per-tenant quotas |

## 5. Chosen stack

| Layer | Choice | Why |
|---|---|---|
| Orchestrator language | TypeScript (Node 22+) | Same language as the web apps we build, first-class official SDK, types for the contracts. |
| Agent engine | [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) (`@anthropic-ai/claude-agent-sdk`) | Claude Code as a library: file and bash tools, subagents, hooks, permissions, sessions, skills, and MCP out of the box. Building this by hand would take months. |
| Non-negotiable rules | Agent SDK hooks with `onFailure: "block"` | Block dangerous commands (merging or pushing, deleting migrations, reading secrets) even if the agent tries, and fail closed if the hook itself fails. |
| Factory code | GitHub repo `codxel/apptoria` | Versioned and reviewed through PRs. The Operator clones it and runs it locally. |
| Phase 1 execution | Local: the `apptoria` CLI and a background process on the Operator's machine | No servers and no hosting cost. Parallel tasks run as local processes, each in its own git worktree. The orchestrator is container-ready from day one (a `Dockerfile`, configuration only through environment variables, no hard-coded local paths), so moving to phase 2 means running the same image in the cloud and switching SQLite for Postgres. |
| Phase 2+ execution | Container workers (Fly.io or Railway) or Anthropic [Managed Agents](https://platform.claude.com/docs/en/managed-agents/overview) | Once there are Clients: per-client isolation, always-on queue. Decided in phase 2, with cost data. |
| Phase 1 queue and state | SQLite in the factory's data folder (`.apptoria/factory.db` inside the factory folder, decision 0015) | One file, no server, same tables as the future Postgres schema. `apptoria status` shows the board. |
| Phase 2+ queue and state | Postgres (Neon or Supabase) | Multi-tenant, cost queries, web dashboard. |
| Products (phase 1) | Local git repositories in the factory's workspace (`.apptoria/projects/<project>` inside the factory folder by default, decision 0015) | Each product has its own repo and `brain/`. Publishing is optional: `apptoria publish <project>` creates or updates its GitHub repo whenever the Operator chooses, and nothing is created on GitHub automatically. The same risk gate applies before and after publishing. |
| Brain | Versioned Markdown in each repo's `brain/` + search index | Auditable with git, readable by humans and agents. See [brain.md](brain.md). |
| UI testing | Playwright (mobile and desktop screenshots) | Feeds the UI reviewer real evidence, not guesses. |
| Error intake | Sentry webhook to the normalizer (phase 2+) | Products only reach production in phase 2, so error intake starts there. |
| Notifications | Terminal output and `apptoria status` in phase 1; channel deferred to phase 2+ | Behind the `Notifier` interface, so adding Slack, Telegram, WhatsApp, or email later changes no machine. |
| Audit | `runs/<task-id>/` in the factory's local data folder + JSON events (phase 1); `events` table in Postgres (phase 2+) | Every step records input, output, model, tokens, cost, and duration. |
| Stack for products | Chosen per product by the Product Supervisor; default for web apps: Next.js + TypeScript + Postgres + Tailwind | The factory builds any type of software (decision 0014). The default covers the common web case and is a starting point, not a restriction (decision 0004). The brain keeps one stack profile per stack used (conventions, test tooling, preview recipe, security checklist). Hosting is deferred to phase 2+. |

Authentication note: Anthropic does not allow third-party products to use claude.ai login; the Agent SDK uses an API key from the Claude Console, stored in the Operator's local environment or in the git-ignored `.env` file of the factory folder (decision 0017), never committed to a repo. Create it with a monthly spend limit.

## 6. Parallelism and isolation

- Each task has a short ID (`T-0042`) and a `factory/T-0042-description` branch in its product's local repo.
- In phase 1 each task runs as a separate local worker process with its own git worktree, started by the background runner (or a terminal command in the foreground). Every run holds a lease in the database that it heartbeats; a dead lease is reaped and the task continues from its last completed step. A lock per task also prevents two runs of the same task.
- The builder works in its own worktree and never touches `main`. Only the orchestrator merges, through one function that checks the risk gate first: on its own for a low-risk change, or a bounded medium-risk change (milestone 8, decision 0027), whose branch is up to date with the default branch, or on the Operator's `apptoria approve`.
- File turns (milestone 7, decision 0026, proposed): after a plan is approved and before it builds, code compares the files the plan expects to change with those of the other active tasks of the product (exact paths, without letter case; a folder only when the plan names one; the product's shared files such as `package.json` and the lockfile do not count). No overlap: the task builds at once, in parallel. Overlap: it waits in `awaiting_turn`, first come first served, with no lease, no slot, and no spend, until the task ahead merges or is cancelled, or the Operator skips the turn (`apptoria turn T-NNNN --skip`). It then starts from the updated default branch with the same plan and a note of what changed; when files the plan names changed, one bounded supervisor call refreshes the plan's expected files, screenshots, increment descriptions, and criterion routes first, never its scope (milestone 8). It is planned again only when code finds the plan no longer valid. Every build of a branch with no commit of its own starts from the current default branch tip.
- Syncing at merge time: when the default branch moved after the review, the `risk` step merges it into the task branch (a merge, never a rebase; the default branch is untouched) and verifies the result again. With no file in common, or only shared files combined by rule (`package.json` by added keys, the lockfile regenerated by the product's package manager, never merged, `PREVIEW.md` as the union of its sections), the approval carries to the synced head without new reviews; files in common or a conflict go back to the builder, and the reviewers see only what changed since the head they approved. The synced head gets its own classification and `risk-gate` check, so the tree that lands is still the tree that was verified. The Operator's `apptoria approve` on a moved branch syncs first and merges under that approval when no builder ran and the risk did not rise; the record names both heads. At most 3 syncs per task; a default branch that moved only in `brain/` needs none. The last gate check and the merge run under a lock per product, so two changes cannot both pass and merge on top of each other.
- Configurable limit on concurrent tasks (default 3 in phase 1, to fit a single machine and control spend). Capacity counts live leases, so terminal runs count too; tasks waiting for the Operator or for a turn take no slot.

## 7. Security and cost control

- **Agent permissions:** a per-machine tool allowlist. Reviewers are read-only. The builder writes only in its worktree and runs commands from an allowlist.
- **Mandatory hooks:** block `git merge` and `git push` by any agent, `--force`, `--no-verify`, any path under `.git` (so no agent can edit the merge hooks), access to `.env` and credential folders, disallowed network commands, and any write under `brain/` by any agent: the brain writer only proposes, and code writes brain files after the `brain-gate` check (decision 0023). The risk classifier and the brain writer have no write tools at all.
- **Merge gate (`risk-gate`):** after the reviews approve a change, code rules and the `riskClassifier` machine set its risk; the final level is the maximum, and the model can raise it, never lower it (decision 0005). Migrations, schema, authentication, payments, infrastructure, deletions, and the product's critical paths are always high, and then the model is not called. A classifier that cannot answer counts as high. The result is recorded as the `risk-gate` check of the head that would merge (the reviewed head, or its sync with the moved default branch), which passes only for low risk or a bounded medium risk (first-round clean review, tests, no dependency, sensitive area, critical path, or new route, under 400 lines outside tests, not a new project; milestone 8), a branch up to date with the default branch, automatic merge switched on, and no review finding accepted by the Operator. In phase 1 the orchestrator is the only component that merges into a product's local `main`, through one function that checks the gate first: it merges a passing change on its own (actor `factory`, never pushed) and every other change only on `apptoria approve T-NNNN` from the Operator. Every decision is recorded with its risk in `06-risk/decision.json`, and a record of an automatic merge with any level but low, or medium marked as bounded, does not parse. A `pre-merge-commit` hook in every product repo refuses a hand merge of a task branch that has no passing check or approval, and a `post-merge` hook warns after a fast-forward; both ask the factory and hold no state (decision 0022). Automatic merge can be turned off for the factory, a session, a product, or a task. Once a product is on GitHub (phase 2+), the same check is posted on the pull request as the required `risk-gate` check, and branch protection with CODEOWNERS replaces the hooks.
- **Daily cap:** `limits.dailyBudgetUsd` caps the factory's spend per local day across all tasks; at the cap tasks wait until midnight instead of blocking. It is a soft cap; the key's monthly spend limit stays the hard stop.
- **Per-task budget:** each machine has a token and dollar cap (`maxBudgetUsd`). If a task exceeds its budget, it stops and escalates.
- **Secrets:** never enter the model's context. In phase 1 they live in the Operator's local environment; in phase 2 in each app's hosting provider secret manager.
- **Internal information:** source labels, brain paths, and machine and model names only appear in `audience: internal` artifacts. Anything a Client sees is generated by code without those fields and passes a leak filter before publishing (see [intake-questionnaire.md](intake-questionnaire.md#visibility-sources-are-internal-only)).
- **Backups of local work:** in phase 1 everything lives on one machine, so the factory backs up what can't be rebuilt: `apptoria backup` copies the SQLite database, the `runs/` folder, and a git bundle of every product repo into `.apptoria/backups`, mirrors it to a folder the Operator chooses (`APPTORIA_BACKUP_DIR`, for example an external drive or a synced cloud folder), and the runner runs it once a day. Publishing a product to GitHub is also an off-machine copy of its code.
- **Publishing:** `apptoria publish <project>` is the only code path that pushes, and only the Operator runs it: the product only (one delivery commit of the default branch without `brain/`, authored by the Operator, decision 0020 as amended on 2026-12-07), never forced, never factory data or secret files, with an optional `GITHUB_TOKEN` handed to git as environment config for that one push (decision 0020).
- **Production data:** agents have no access to production databases. When error intake starts (phase 2+), they see the stack trace and context, not Client data.

## 8. Evolution toward multi-tenant

| Aspect | Phase 1: personal tool | Phase 2: services and sales | Phase 3: self-service |
|---|---|---|---|
| Relationship with the requester | The Operator requests and approves | The Operator is the Client's intermediary: relays the questionnaire, plan, and previews, and brings back the answers | The User deals with the factory directly |
| Intake | Local CLI `apptoria task "..."` | CLI plus GitHub issues and Sentry; the Operator enters the Client's requirements | Public web app where the User describes their app |
| Execution | Local, on the Operator's machine | Container workers or Managed Agents | Same, with autoscaling and per-tenant quotas |
| State | Local SQLite | Postgres with `tenant_id` on every table | Same + usage-based billing |
| Products | Local repos, pushed to GitHub at will | Repos on GitHub with PRs, hosting, and deploys | Same, created by the platform |
| Brain | `brain/` per repo + global factory brain | Global brain + per-client and per-project brains | Same; vertical templates as base brains |
| Human approval | The Operator on everything medium or high risk | The Operator approves, after confirming the initial plan with the Client | The User approves their plan; the factory decides the rest based on its quality track record |
| Billing | None | Manual (prices from the business document) | International payment gateway, plans, and usage metering |

The machines don't change between phases. What grows is the control plane around them (intake, queue, state, dashboard, and billing). That is why `tenant_id` and `project_id` are part of the `Task` type from phase 1, even with a single value.

### 8.1 How we grow without redesigning

Rule for every design decision: **design for all 3 phases, build only what the current phase needs.** What makes that possible from phase 1:

| Mechanism | In phase 1 | What it enables later |
|---|---|---|
| Interfaces (ports) for every external dependency: `TaskQueue`, `TaskStore`, `Runner`, `Notifier`, `PreviewHost`, `ProjectHost`, `AgentEngine` (one per provider, decision 0016), `IntakeChannel` with `IntakeLedger` and `IntakeCursors`, `FailureStore`, `BrainEntryIndex`, `ProjectLocks`, `LearnedBrainStore` | Local implementations: SQLite, local processes, terminal, localhost previews, local git repos, CLI; `IntakeChannel` has an empty channel list in phase 1 (only `apptoria task` creates tasks), the ledger and cursors are SQLite tables, project locks are pid lock files, and factory-wide lessons are files under `<APPTORIA_HOME>/learned/` | Switch to Postgres, workers, GitHub repos and PRs, hosted previews, a portal, or Managed Agents by implementing the same interface, without touching the machines |
| `tenantId` and `projectId` on `Task` and every record | A single value | Multi-tenant without migrating data |
| `audience` field (`internal` / `client`) on every artifact | Everything is internal | The Operator forwards to the Client (phase 2) and the User sees their own (phase 3) without manual filtering |
| Roles instead of people: Operator, Client, User | One Operator | Multiple Operators, Clients through an intermediary, direct Users |
| Layered brain (factory, client, project) | Factory and project only | Per-client brains and vertical templates |
| Versioned JSON machine contracts | v1 | Evolve with compatible versions instead of rewriting |

Before closing each milestone of the build plan, we ask: **does what we built force a redesign in phase 2 or 3?** If the answer is yes, we fix it before moving on.

## 9. Open decisions for the Operator

1. ~~**Other model families.**~~ Decided on December 5, 2026: Claude models only in phase 1. Another family can be added later as an engine selected per machine in the config (see `brain/decisions/0006` and `0016`).
2. ~~**Phase 1 execution.**~~ Decided on December 6, 2026: the factory runs locally and products are local projects pushed to GitHub at will (see `brain/decisions/0013`).
3. **Hosting for Client apps.** Deferred to phase 2+. The current proposal is Vercel + Supabase.
4. **Notification channel** (Telegram, WhatsApp, Slack, or email). Deferred to phase 2+; phase 1 uses the terminal.

## 10. Related documents

- [chain-of-command.md](chain-of-command.md): authority levels, role functions, interactions, and escalation.
- [brain.md](brain.md): persistent memory design.
- [intake-questionnaire.md](intake-questionnaire.md): requirements analysis, questionnaire, and ready plan.
- [previews.md](previews.md): usable mini versions during development.
- [task-lifecycle.md](task-lifecycle.md): task states, retries, and audit log.
- [operations.md](operations.md): running the factory day to day: runner, logs, spend, backup and restore, publish.
- [build-plan.md](build-plan.md): phased plan to build the minimum version (step 3).
- [../brain/](../brain/): the factory's own initial brain, with this document's decisions already recorded.
