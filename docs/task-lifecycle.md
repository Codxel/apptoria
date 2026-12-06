# Task lifecycle

## The Task object

Everything that enters the factory becomes a `Task`. It is the only format the machines know.

```ts
type Task = {
  id: string;               // "T-0042"
  tenantId: string;         // "codxel" in phase 1; a client in phase 2+
  projectId: string;        // target repo, e.g. "codxel/inventory-demo"
  source: "manual" | "github_issue" | "sentry" | "brain" | "preview_feedback";
  kind: "feature" | "bugfix" | "chore" | "new_project" | "brain";
  title: string;
  description: string;      // clean text, in the original language
  attachments: string[];    // URLs of traces, screenshots, issues
  priority: "low" | "normal" | "urgent";
  requestedBy: string;      // who asked for it (for audit and permissions)
  budgetUsd: number;        // spend cap for the whole task
  previews: PreviewConfig;  // see previews.md; default depends on kind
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
    human_review --> merged: Operator approves the PR
    human_review --> building: Operator requests changes
    automerge --> merged: green checks
    merged --> learning: brain writer
    learning --> done
    building --> blocked: budget exhausted or round limit
    approving --> blocked: 3 rounds without approval
    blocked --> building: Operator gives instructions
    blocked --> cancelled
    done --> [*]
    cancelled --> [*]
```

In phase 1 each state is a label on the task's issue (`factory:building`, `factory:blocked`, ...), so the GitHub project board shows the factory in real time with no dashboard to build.

Notes:

- `awaiting_answers` takes no capacity and spends no budget. Cycle details in [intake-questionnaire.md](intake-questionnaire.md).
- `previewing` doesn't block the build: preview feedback goes to `analyzing` as "keep refining" without stopping the next increment, unless it changes scope. Details in [previews.md](previews.md).

## When the plan needs human approval

By rule (code, not model):

- `kind = new_project` (in phase 2 the Operator confirms the plan with the Client before approving it; it's what the Client signs off on per the business plan).
- The spec changes the data model, authentication, or payments.
- The spec contradicts an accepted brain decision.
- The task comes from someone other than the Operator (phase 3, self-service).
- The analysis ended with unanswered assumptions on medium- or high-risk points.

In all other cases the spec is posted as a comment on the issue and the build continues without waiting.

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
| Files marked critical in `CODEOWNERS` | |

A change to copy, styles, or UI components only, with green tests and no new dependencies, is low risk: it merges on its own, like the green button example in the video.

**Model (Opus 5.5):** reads the spec and the diff and answers `low | medium | high` with reasons in JSON. It catches what paths miss, for example a new SQL query inside a component.

**Enforcement:** the `risk-gate` action posts the result as a required check on the PR. With low risk it passes and enables auto-merge. With medium or high, the check passes only once the Operator approves. Branch protection on `main` requires the check, so no agent can bypass it.

## Loops and limits

| Loop | Limit | When exceeded |
|---|---|---|
| Builder vs. CI | 3 attempts | `blocked`, with the last error |
| Builder vs. approver | 3 rounds | `blocked`, with the pending findings |
| Task budget | `budgetUsd` (default $10 in phase 1) | The current machine stops and the task goes to `blocked` |
| Total duration | 5 h (the Actions limit is 6 h) | `blocked` |

A blocked task is never silently dropped: it leaves a comment on its issue saying what happened and what it needs.

## Audit log

Every machine writes to `runs/<task-id>/`:

```
runs/T-0042/
  task.json
  00-analysis/    round-N/{analysis,questionnaire.internal,questionnaire,answers}.json
                  plan.internal.md  plan.md  approval.json
  01-spec/        input.json  output.md   meta.json
  02-build/       input.json  build-report.json  transcript.jsonl  meta.json
  03-verify/      ci-report.json
  04-review/      security.json  ux.json  ui.json  code.json  screenshots/
  05-approve/     verdict.json   (one per round: verdict-1.json, verdict-2.json)
  06-risk/        risk.json
  previews/       P1/{preview.json, what-to-test.md, feedback.json}
  events.jsonl    one event per state transition
```

`meta.json` stores model, prompt version, input and output tokens, cached tokens, cost in USD, duration, and result. With this we can answer "why was this done" and "how much did it cost" for any task.

In phase 1 the folder is uploaded as a GitHub Actions artifact and linked from the issue; the cost summary is posted as a comment. In phase 2 the events go to Postgres for the dashboard.
