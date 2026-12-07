# Task lifecycle

## The Task object

Everything that enters the factory becomes a `Task`. It is the only format the machines know.

```ts
type Task = {
  id: string;               // "T-0042"
  tenantId: string;         // "codxel" in phase 1; a client in phase 2+
  projectId: string;        // target product, e.g. "inventory-demo" (a local repo in phase 1)
  source: "manual" | "github_issue" | "sentry" | "brain" | "preview_feedback";
  kind: "feature" | "bugfix" | "chore" | "new_project" | "brain";
  title: string;
  description: string;      // clean text, in the original language
  attachments: string[];    // paths or URLs of traces, screenshots, issues
  priority: "low" | "normal" | "urgent";
  requestedBy: string;      // who asked for it (for audit and permissions)
  budgetUsd: number;        // spend cap for the whole task
  previews: PreviewConfig;  // see previews.md; default depends on kind
  language: "es" | "en";    // requester's language for questionnaires and client plans (default "en")
  createdAt: string;
};
```

## States

```mermaid
stateDiagram-v2
    [*] --> queued: normalizer creates the task
    queued --> analyzing: capacity available (Supervisor, analyze mode)
    analyzing --> awaiting_answers: ambiguous points (questionnaire)
    awaiting_answers --> analyzing: requester answers
    analyzing --> plan_ready: no ambiguous points (Supervisor, plan mode)
    plan_ready --> plan_review: needs human approval
    plan_review --> building: Operator approves (phase 2: after checking with the Client)
    plan_review --> analyzing: keep refining
    plan_review --> cancelled: requester cancels
    plan_ready --> building: no approval needed
    building --> verifying: builder finishes an increment
    verifying --> building: CI fails (max 3)
    verifying --> previewing: increment green and preview due
    previewing --> building: preview published, increments left
    verifying --> building: increment green, increments left
    verifying --> reviewing: last increment green
    reviewing --> approving: 4 reviews ready
    approving --> building: changes requested (max 3 rounds)
    approving --> risk: approved
    risk --> automerge: low risk
    risk --> human_review: medium or high risk
    human_review --> merged: Operator approves (factory approve)
    human_review --> building: Operator requests changes
    automerge --> merged: green checks
    merged --> learning: brain writer
    learning --> done
    building --> blocked: budget exhausted or round limit
    approving --> blocked: 3 rounds without approval
    blocked --> building: Operator gives instructions
    blocked --> reviewing: retry a failed review or approval step
    blocked --> analyzing: Operator gives instructions (no approved plan yet)
    blocked --> cancelled
    done --> [*]
    cancelled --> [*]
```

In phase 1 each state is a row in the local SQLite database, and `factory status` shows every task and its state in the terminal. In phase 2 the same states live in Postgres and feed a web dashboard.

Notes:

- `awaiting_answers` takes no capacity and spends no budget. Cycle details in [intake-questionnaire.md](intake-questionnaire.md).
- `previewing` doesn't block the build: preview feedback goes to `analyzing` as "keep refining" without stopping the next increment, unless it changes scope. Details in [previews.md](previews.md).
- Any active state may go to `blocked` (budget, duration limit, a step that fails, the leak filter, a security tripwire), and any state that is not terminal may go to `cancelled`. A failed step gets a cause; a cause a retry cannot fix (for example a tool the engine refused or an invalid schema) is not retried, and after the same one twice `factory resume` needs `--force` (decision 0018).
- Leaving `blocked` (`factory resume`, instructions optional), in this order:
  - Blocked while building or verifying, with an approved plan: back to `building` (also for a fix round).
  - Blocked while reviewing or approving after the round limit (`limits.maxApprovalRounds` rounds with changes requested): back to `building` for another fix round with the Operator's instructions; rounds keep their numbers (4, 5, 6) and start a fresh cycle of the limit.
  - Blocked while reviewing or approving for another reason (a failed reviewer or approver, the budget): back to `reviewing`. Every valid artifact is reused and only what is missing runs again. Reviewers and the approver never see the Operator's instructions; the next builder run does.
  - Otherwise: back to `analyzing` with the Operator's instructions.
- Review: the four reviewers (security, UX, UI, code) read the change with a clean context, in parallel, and never see the builder's transcript or report. UX and UI are skipped by rule when the change has no UI, and carried forward from the previous round when a fix touched no UI file and none of their findings was in the fix list. With no in-scope finding of medium severity or above, the verdict is `approve` by rule and the approver is not called; the approver can never approve over an open critical or high finding. Findings flagged as changing the scope go to the Supervisor (`scope` mode); out-of-scope ones become lines in `backlog.jsonl` and `factory status T-NNNN` counts them.
- Milestone 2 ends at `risk`: after approval the task parks there with the note `Approved in round N. Ready for risk classification and merge (milestone 4). Branch <branch>`. `risk` has no handler until milestone 4, so the run stops there. A milestone 1 task parked at `reviewing` runs review round 1 on `factory resume`.

## When the plan needs human approval

By rule (code, not model):

- `kind = new_project` (in phase 2 the Operator confirms the plan with the Client before approving it; it's what the Client signs off on per the business plan).
- The spec changes the data model, authentication, or payments.
- The spec contradicts an accepted brain decision.
- The task comes from someone other than the Operator (phase 3, self-service).
- The analysis ended with unanswered assumptions on medium- or high-risk points.

In all other cases the spec is saved with the task and shown in `factory status`, and the build continues without waiting.

## Risk classification

The final level is the **maximum** of the rules and the model. The model can raise the risk, never lower it.

**Code rules (`risk-rules.ts`):**

| High risk if the diff touches... | Medium risk if... |
|---|---|
| Database migrations or schema | More than 400 lines changed |
| Authentication, authorization, sessions | More than 15 files |
| Payments, invoicing | New dependencies |
| Infrastructure, CI/CD, environment variables | Public API changes (routes, contracts) |
| `brain/decisions/`, `brain/security.md` | Any other backend file |
| Deletion of code or test files | |
| Files listed as critical in the product brain | |

A change to copy, styles, or UI components only, with green tests and no new dependencies, is low risk: it merges on its own, like the green button example in the video.

**Model (Opus 5.5):** reads the spec and the diff and answers `low | medium | high` with reasons in JSON. It catches what paths miss, for example a new SQL query inside a component.

**Enforcement (phase 1, local):** only the orchestrator merges into a product's local `main`, and it does so only if `risk.json` is low or the Operator ran `factory approve T-NNNN`. Agents cannot merge or push (hooks block it), and a git `pre-merge-commit` hook in each product repo refuses merges that lack a valid gate record. To review, the Operator runs `factory review T-NNNN` (summary, diff, reviews, and risk reasons) and then `factory approve` or `factory reject` with comments.

**Enforcement (phase 2+, on GitHub):** the same result is posted as the required `risk-gate` check on the PR, and branch protection plus CODEOWNERS require the Operator's approval for medium or high risk.

## Loops and limits

| Loop | Limit | When exceeded |
|---|---|---|
| Builder vs. CI | 3 attempts | `blocked`, with the last error |
| Builder vs. approver | 3 rounds | `blocked`, with the pending findings |
| Task budget | `budgetUsd` (default $10 in phase 1) | The current machine stops and the task goes to `blocked` |
| Total duration | 5 h by default (configurable) | `blocked` |

A blocked task is never silently dropped: it stays in `factory status` with what happened and what it needs, and the terminal notifies the Operator.

## Audit log

Every machine writes to `runs/<task-id>/`, in the factory's local data folder (`.apptoria/runs/` inside the factory folder) in phase 1, never inside the product repo:

```
runs/T-0042/
  task.json
  00-analysis/    round-N/{analysis,questionnaire.internal,questionnaire,answers}.json
                  plan.internal.md  plan.md  approval.json
  01-spec/        input.json  output.md   meta.json
  02-build/       input.json  build-report.json  transcript.jsonl  meta.json
  03-verify/      ci-report.json
  04-review/      round-N/{security,ux,ui,code}/review.json  screenshots/
  05-approve/     verdict-N.json (one per round: verdict-1.json, verdict-2.json)
  06-risk/        risk.json
  previews/       P1/{preview.json, what-to-test.md, feedback.json}
  events.jsonl    one event per state transition
```

`meta.json` stores model, prompt version, input and output tokens, cached tokens, cost in USD, duration, and result. With this we can answer "why was this done" and "how much did it cost" for any task.

Refinements in milestone 1, all additive:

```
runs/T-0042/
  run.json  cost.json  manifest.jsonl  .lock     resume cursor, cost summary, artifact list with audience, task lock
  intake/            input.json  output.json  meta.json
  00-analysis/round-N/  input.json  meta.json  [meta.attempt-K.json]  transcript.jsonl
  00-analysis/       approvals.jsonl           one line per plan decision
  01-spec/           spec.json  transcript.jsonl
  02-build/<Ik>-a<n>/  input.json  build-report.json  transcript.jsonl  meta.json
  03-verify/<Ik>-a<n>/ ci-report.json  lint.log  types.log  test.log  install.log
```

- Builds and verifications get one folder per increment and attempt (`I1-a1`, `I1-a2`, ...).
- `meta.json` holds the final attempt of a step; earlier attempts are `meta.attempt-K.json`. Total spend is the sum over every meta file.
- `cost.json` keeps the Supervisor's cost on its own line.
- `manifest.jsonl` records the `audience` (`internal` or `client`) of every file, Markdown included. Only `questionnaire.json` and `plan.md` are client files, and they are written only through the leak filter.
- Lifecycle state stays in SQLite; `run.json` is the resume cursor for `factory resume`.
- Task worktrees live in `<APPTORIA_HOME>/worktrees/`, outside every product repo.

Additions in milestone 2, all `internal`:

```
runs/T-0042/
  02-build/R1-a1/            fix unit for verdict round 1 (same files as an increment attempt)
  03-verify/R1-a1/
  04-review/round-N/
    input.json               review bundle: diff summary, CI reports, UI detection, previous findings
    diff.patch
    screenshots/             capture.json  home-desktop.png  home-mobile.png ...
    security/  ux/  ui/  code/    each: input.json  review.json  meta.json  [meta.attempt-K.json]  transcript.jsonl
  05-approve/
    round-N/scope/           input.json  meta.json  transcript.jsonl   (only when findings were flagged)
    round-N/scope-ruling.json
    round-N/                 input.json  meta.json  transcript.jsonl   (approver; absent for a rule verdict)
    verdict-N.json
  backlog.jsonl              out-of-scope findings, one per line
```

- Fix units are named `R<round>` after the verdict they answer and go through the same build and verify loop as increments.
- `run.json` gains `reviewRound`, `fixRound`, and `lastFailure` (the last failed step, its cause, and how many times it failed in a row).
- `meta.json` gains the provider, the failure cause, and the refused tool calls.
- `factory status T-NNNN` shows the review round, each review's finding counts by severity, the last verdict, the backlog count, the refused tool calls per step, and the last failure.

In phase 1 the folder stays on the Operator's machine and is included in `factory backup`; `factory cost T-NNNN` prints the cost summary. In phase 2 the events go to Postgres for the dashboard.
