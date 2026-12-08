# Previews during development

## What they're for

A preview is a usable mini version of the app, published at a URL while the factory keeps building. It lets the requester try the progress, catch misunderstandings early, and give feedback before the work is finished. It is optional and the requester chooses the frequency.

## Configuration

Defined per project in the brain (`brain/product.md`) and can be overridden per task:

```ts
type PreviewConfig = {
  mode:
    | "off"              // no previews (default for bugfix and chore)
    | "per_milestone"    // one per usable increment in the plan (default for new_project)
    | "every_n_tasks"    // every N completed tasks in the project
    | "daily"            // one per day if there was progress
    | "on_demand";       // only when the requester asks ("apptoria preview T-0042")
  n?: number;            // for every_n_tasks
  notify: boolean;       // notify the requester with the URL and what to test
};
```

The intake questionnaire includes the frequency question when the task is `new_project` and the brain doesn't define it yet.

## How it fits the flow

1. When writing the plan, the Supervisor splits it into **usable increments**: each one can be opened and tried on its own (for example, "1. login and product catalog", "2. create orders", "3. assign deliveries").
2. When an increment passes deterministic verification (tests, build) and a quick security review, and a preview is due per the frequency, the orchestrator publishes it.
3. The preview is deployed from the task's branch, **never from `main`**, and skips the risk classifier because nothing is merged.
4. The factory posts the URL with a "what to test" note and known limitations (what doesn't work yet).
5. Feedback on the preview goes back to the same task as analysis input (keep refining). If it changes scope, the Supervisor updates the plan and flags it for approval.
6. The build doesn't stop to wait for feedback: it moves on to the next increment.

```mermaid
flowchart LR
    BU[Builder finishes increment] --> CI[Verification]
    CI --> F{Preview due<br/>per frequency?}
    F -- no --> NX[Next increment]
    F -- yes --> SR[Quick security review]
    SR --> PV["Publish preview<br/>URL + what to test"]
    PV --> NX
    PV --> FB[Requester feedback] --> AN[Analysis: keep refining]
```

## Preview requirements

- **Actually usable:** sample data loaded (fictional products, orders, customers) and test users with the plan's roles, so it can be explored without setting anything up.
- **Fake data only:** never real client data or production secrets.
- **Protected:** local only in phase 1; password or private-link access once hosted (phase 2+).
- **Temporary:** deleted when the task merges or after 14 days.
- **Labeled:** a visible "Preview, not the final version" banner with the task ID and date.

## Implementation

| Phase | How |
|---|---|
| 1 (personal tool) | Local: the orchestrator starts the app from the task's worktree on a free port (for example `http://localhost:4317`) with a local database seeded with sample data, and stops it when the task merges. `apptoria preview T-NNNN` opens it. Nothing is deployed to the internet. |
| 2 (clients) | Hosted preview deployments (provider decided in phase 2, behind the `PreviewHost` interface). The URL and the "what to test" note go to the Operator, who decides whether and when to share them with the Client and enters the Client's feedback in the task. |
| 3 (self-service) | The preview is shown inside the platform, next to the chat with the User, who comments directly. |

The publishing machine is code (`preview-publisher`), not an agent. The "what to test" note is written by Sonnet 5.5 from the increment and its acceptance criteria.

## Cost

Each preview adds the cost of the quick security review (estimate: under $0.50) and temporary hosting (usually covered by the provider's free or base plan). That's why it's optional and off by default for small tasks.

## Artifacts it leaves

```
runs/T-0042/previews/
  P1/preview.json     URL, commit, increment, date, status (active or deleted)
  P1/what-to-test.md
  P1/feedback.json    Feedback received
```
