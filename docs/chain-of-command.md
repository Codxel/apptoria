# Chain of command

Who decides what in the factory, how the roles interact, and where problems escalate. Authority flows down; escalations flow up. A lower level can never override a higher one.

## Authority levels and functions

```mermaid
flowchart TD
    subgraph EXT["Outside the factory"]
        CL["Client (phase 2)<br/>commissions an app<br/>never talks to the factory"]
        US["User (phase 3)<br/>self-service requester"]
    end

    OP["1. OPERATOR (human)<br/>final authority<br/>approves plans, medium- and high-risk merges, brain decisions<br/>stops, cancels, redirects any task<br/>Client's intermediary in phase 2"]

    subgraph L2["2. FACTORY CONTROL (code)"]
        RU["Factory rules<br/>hooks, risk-gate merge gate,<br/>security.md, budgets, limits"]
        OR["Orchestrator<br/>runs the sequence, retries, limits,<br/>state, concurrency<br/>only thing that starts machines and merges<br/>merges low risk on its own through the gate"]
    end

    PS["3. PRODUCT SUPERVISOR (Fable 5.2)<br/>one per product<br/>analysis, questionnaire, spec,<br/>scope, priorities, acceptance criteria,<br/>in-scope answers for other agents"]

    subgraph L4["4. EXECUTION AGENTS"]
        BU["Builder (Opus 5.5)<br/>TDD code on task branch"]
        RV["Reviewers<br/>security, UX, UI, code"]
        AP["Approver (Opus 5.5)<br/>consolidates reviews"]
        RC["Risk classifier<br/>rules + Opus 5.5"]
        BW["Brain writer (Sonnet 5.5)<br/>proposes brain entries"]
    end

    CL <-->|"requirements, answers,<br/>approval, feedback"| OP
    US -->|"requirements, answers,<br/>approval, feedback (phase 3)"| OR

    OP -->|"tasks, answers, approvals,<br/>instructions"| OR
    RU -.->|"constrains"| OR
    RU -.->|"constrains"| PS
    RU -.->|"constrains"| L4
    OR -->|"starts, with task context"| PS
    OR -->|"starts, with approved spec"| BU
    OR --> RV
    OR --> AP
    OR --> RC
    OR --> BW
    PS -->|"spec, increments,<br/>acceptance criteria"| BU
    PS -->|"spec to review against"| RV
```

| Level | Role | Kind | Main functions | Cannot |
|---|---|---|---|---|
| 1 | **Operator** | Human | Final say on everything. Approves plans that need a human, medium- and high-risk merges, and brain decisions. Relays between the Client and the factory in phase 2. | |
| 2 | **Factory rules** | Code and config | Hooks, the `risk-gate` merge gate (plus branch protection once a product is on GitHub), `brain/security.md`, budgets, and loop limits. Hold even if every agent is wrong. | Be changed by any agent |
| 2 | **Orchestrator** | Code | Moves each task through the machines, enforces limits and budgets, keeps state, and is the only component that starts agents and merges. Merges a low-risk change on its own when the `risk-gate` check passes (low risk, up to date with the default branch, automatic merge on); every other change only on the Operator's approval. Never pushes. | Make product decisions, merge anything the gate did not pass without the Operator, push |
| 3 | **Product Supervisor** | Agent, Fable 5.2 | Owns one product: analyzes requirements, writes the questionnaire and the spec, picks the stack, sets scope, priorities, acceptance criteria, and increments. Answers in-scope questions from execution agents and decides whether out-of-scope findings become new tasks. | Write code, approve or merge changes, lower risk, approve its own plan when a human is required, override levels 1 and 2 |
| 4 | **Builder** | Agent, Opus 5.5 | Implements the spec with TDD on the task branch. | Push to `main`, change scope, edit `brain/` |
| 4 | **Reviewers** | Agents | Review security, UX, UI, and code with clean context against the spec and the brain. | Edit code, see the builder's conversation |
| 4 | **Approver** | Agent, Opus 5.5 | Consolidates the four reviews into approve or changes requested. | Merge, override the risk classifier |
| 4 | **Risk classifier** | Code + agent | Sets low, medium, or high risk; the highest of rules and model wins. The rules run first; when they already say high, the model is not called. | Lower a risk the rules raised, use any tool, see the reviews, merge |
| 4 | **Brain writer** | Agent, Sonnet 5.5 | Proposes new brain entries (decisions, lessons, glossary terms, conventions) after a merge, each with evidence from the task. Code validates and writes them; project lessons and glossary terms apply on their own, decisions and conventions wait for the Operator (decision 0023). | Write any file, set the level of its own entries, approve its own decisions, or change `brain/security.md` or `brain/factory.json` |
| | **Client** | Human, phase 2 | Commissions an app; answers and approves through the Operator. | Talk to the factory directly, see internal information |
| | **User** | Human, phase 3 | Requests and approves their own app through the platform, and answers the intake questionnaire directly (client version). | See internal information, override levels 1 and 2 |

## The questionnaire in all 3 phases

The intake questionnaire exists in every phase. The Product Supervisor always writes it and the orchestrator always delivers it; what changes is who answers.

| Phase | Who answers | Version they see | How it arrives |
|---|---|---|---|
| 1. Personal tool | Operator | Internal, with the source of each point | In the terminal (`apptoria answer`) or a Markdown file |
| 2. Services | Client, through the Operator | The Operator sees the internal version; the Client gets the client version, with no sources | The Operator forwards it through their own channel (email, WhatsApp, or a call) and enters the answers |
| 3. Self-service | User, directly | Client version only, with no sources | Form in the platform, with options and a free-text field |

## How a task moves and where it escalates

```mermaid
sequenceDiagram
    autonumber
    participant R as Requester<br/>(Operator, or User in phase 3)
    participant O as Orchestrator
    participant S as Product Supervisor
    participant B as Builder
    participant V as Reviewers + Approver
    participant K as Risk classifier

    R->>O: New task
    O->>S: Analyze
    S-->>O: Questionnaire
    O-->>R: Questions (client version)
    R->>O: Answers
    O->>S: Re-analyze, then plan
    S-->>O: Spec + increments
    O-->>R: Plan for approval (if rules require it)
    R->>O: Approve
    O->>B: Build increment N
    B-->>O: Scope question
    O->>S: Question
    S-->>O: Answer (within approved plan)
    O->>B: Continue
    B-->>O: Increment done, CI green
    O->>V: Review
    V-->>O: Changes requested (max 3 rounds)
    O->>B: Fix
    V-->>O: Approved
    O->>K: Classify risk (rules first, then the model)
    K-->>O: Level and reasons
    O->>O: Low, up to date, automatic merge on: merge into local main through the gate (never pushed)
    O-->>R: Otherwise: review request with the level and the reason
    R->>O: apptoria approve or reject (phase 2+: PR approval)
```

## Escalation paths

| Situation | Goes to | What happens |
|---|---|---|
| An execution agent has a scope question | Product Supervisor (via the orchestrator) | Answered if the approved plan or the brain covers it; otherwise escalated |
| The answer would change the approved scope | Operator (phase 2: who checks with the Client) or User (phase 3) | The Supervisor updates the plan and the task returns to plan review |
| A reviewer finding is out of scope | Product Supervisor | Becomes a new task in the product backlog |
| CI fails 3 times, or 3 review rounds without approval | Operator | Task goes to `blocked` with the last error or findings |
| Budget or time limit reached | Operator | The orchestrator stops the current machine; task `blocked` |
| A hook blocks an action | Orchestrator, then Operator | The step fails; repeated blocks put the task in `blocked` |
| Medium or high risk, a classifier that cannot answer, or a low-risk change that is behind the default branch | Operator | The merge waits for `apptoria approve` (a PR approval in phase 2+); `risk-gate` enforces it. A low-risk change that passes the gate is merged by the orchestrator on its own |
| The automatic merge is refused (modified files, a conflict, a moved branch) | Operator | The task waits at `human_review`; nothing is lost and nothing is retried on its own |
| The brain writer proposes a decision, a convention, a superseding entry, or a factory-wide lesson | Operator | The task ends `done` with the entries waiting; `apptoria brain approve` applies them, `apptoria brain reject` drops them. The next task does not see them until then |
| A brain change is refused (modified files, a conflict, another brain change in progress) | Operator | The entries keep waiting with the reason; `apptoria brain apply` or `approve` later. Nothing changed |
| A failure is a factory defect (for example a tool the engine refused) | Operator | One notice; `apptoria failures` lists it. It is fixed in code, never turned into guidance for agents |
| Questionnaire unanswered for 14 days | Operator | Task goes to `blocked` |
| The Supervisor's request is refused by the model | Orchestrator | Automatic fallback to Opus 5.5 |

The Operator can intervene at any point: stop, cancel, answer, or redirect a task. Nothing below level 1 can do that to the Operator's decisions.
