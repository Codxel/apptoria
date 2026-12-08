# ApptorIA Milestone 1 implementation design

Status: design for milestone 1, written by the design agent (Fable 5.2) and implemented by the coding agents. Where the code and this document differ, the code and its tests win; differences are listed in the milestone PR.

Analysis, questionnaire, plan approval, and builder running locally. Written for the engineer who will code it in one PR. All paths are under `/home/user/apptoria`. SDK names were checked against `/tmp/sdkprobe/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts` (0.3.337) and `sdk-tools.d.ts`.

Not verified here: nothing was executed against a live API, and the SDK's refusal fallback behavior without a dialog handler is ambiguous in the types (section 4.3 handles both cases).

---

## 1. Scope

### In

- `apptoria task "<text>" --repo <path> [--kind] [--lang] [--project] [--budget] [--no-input]`: normalizer, Supervisor analyze, questionnaire in the terminal, Supervisor plan, approval rules and terminal approval, builder per increment in a worktree, deterministic verification, CI retry loop (max 3).
- `apptoria resume T-NNNN [--instructions "<text>"] [--no-input]` and `apptoria cancel T-NNNN`.
- New packages `machines`, `hooks`, `orchestrator`; new adapters; new core schemas and ports.
- PreToolUse policy engine (fail closed) for Supervisor and builder.
- Audit log in `<APPTORIA_HOME>/runs/<task-id>/` with `meta.json` per agent step, `events.jsonl`, `cost.json`, and an artifact manifest carrying `audience`.
- Code renderers for client artifacts plus the leak filter.
- Budget and active-duration limits, leading to `blocked`.
- Fake `AgentRunner` and a full end-to-end test with real local git in temp dirs.

### Out, and how M1 stands in

| Deferred | Milestone | M1 stand-in |
|---|---|---|
| Reviewers, approver | 2 | After the last green increment the task moves `verifying -> reviewing` and parks with the note `Verified. Ready for review (reviewers arrive in milestone 2). Branch <branch>`. Chosen over `blocked` because nothing failed and M2 can pick the task up from `reviewing` unchanged. |
| Brain MCP (`brain_search`, `brain_read`) | 2 | `BrainReader` port with a file adapter. Core files are inlined in the system prompt, decisions are given as an index, and the Supervisor opens full entries with `Read`. |
| Builder scope questions to the Supervisor | 2 | `BuildReport.status = "needs_clarification"` sends the task to `blocked` with the questions in the note. |
| Background runner, parallel tasks, `apptoria answer/review/approve/reject/cost/backup/publish` | 3 | Foreground process per task. A per-task lock file prevents double runs. `apptoria resume` continues from persisted state. |
| Markdown questionnaire file round trip | 3 | Terminal prompt only. |
| Risk classifier, merge gate, `pre-merge-commit` hook | 4 | Nothing merges in M1. A code tripwire verifies the product's default branch did not move during a builder run. |
| Brain writer, `apptoria new`, stack profiles | 5 | `--kind brain` is rejected with a clear message. `new_project` works against an existing repo with at least one commit. |
| Previews | 6 | `Task.previews` is stored and ignored. `previewing` is never entered. |
| Duplicate task detection, 7 and 14 day answer reminders, rebase when `main` moves, build/coverage/secret/dependency scanning in verification | later | Not built. Verification is lint, types, tests only. |
| Budget extension for a budget-blocked task | 3 | A budget-blocked task can only be cancelled in M1. |

---

## 2. Package and file layout

### New packages (each with `package.json`, `tsconfig.json`, `src/`, `test/`, same export conditions as existing packages)

```
packages/hooks/                      depends on: core. No SDK dependency (pure policy).
  src/index.ts
  src/types.ts                       ToolCall, GuardDecision, ToolPolicy
  src/secrets.ts                     isSecretPath(), secret token patterns
  src/paths.ts                       resolveInside(root, p) with realpath of nearest existing parent, win32 case folding
  src/shell.ts                       tokenizer: split a Bash command into segments, tokens, redirections
  src/bash-rules.ts                  allowlist and per-program rules (section 7)
  src/policies.ts                    supervisorPolicy(), builderPolicy(), noToolsPolicy()
  src/evaluate.ts                    evaluateToolCall(policy, call): GuardDecision. Never throws outward: any internal error returns deny.

packages/machines/                   depends on: core. One folder per machine.
  src/index.ts
  src/run-machine.ts                 runMachine(): builds AgentRunRequest from config, validates output, retry with feedback, refusal fallback, returns result + StepMeta list
  src/prompt-version.ts              sha256 (12 hex) of a prompt template
  src/brain-context.ts               renderBrainContext(BrainSnapshot): string for system prompts
  src/normalizer/{prompt.ts,schema.ts,run.ts}
  src/supervisor/{prompt.analyze.ts,prompt.plan.ts,schema.ts,validate.ts,run.ts}
  src/builder/{prompt.ts,schema.ts,run.ts}

packages/orchestrator/               depends on: core, machines, hooks. No adapter imports (ports only).
  src/index.ts
  src/orchestrator.ts                createOrchestrator(deps): { createTask, run, submitAnswers, decidePlan, cancel, unblock }
  src/driver.ts                      loop: read state, dispatch to a handler, until parked or terminal
  src/transitions.ts                 ALLOWED_TRANSITIONS table + move() wrapper over TaskStore.transition that also appends the RunEvent
  src/run-state.ts                   RunState cursor read/update (run.json)
  src/budget.ts                      spent(), remaining(), capFor(machine), activeDurationMs() derived from StepMeta files
  src/approval-rules.ts              planApprovalReasons(task, analysis, spec, requesterRole)
  src/handlers/intake.ts             normalizer + task creation
  src/handlers/analyzing.ts          analyze round, then plan mode when no questions
  src/handlers/awaiting-answers.ts
  src/handlers/plan.ts               plan_ready and plan_review
  src/handlers/building.ts
  src/handlers/verifying.ts
  src/verify/discover.ts             verification command discovery (section 7.4)
  src/verify/run-checks.ts           runs checks through CommandRunner, builds CiReport
  src/render/i18n.ts                 es/en label tables
  src/render/questionnaire.ts        toClientQuestionnaire(), questionnaire text for the terminal
  src/render/plan-internal.ts        plan.internal.md
  src/render/plan-client.ts          plan.md
  src/render/spec-md.ts              01-spec/output.md
  src/publish.ts                     writeClientArtifact(): leak filter then RunLog.write with audience "client"
```

Decision: prompts are TypeScript modules (`prompt.ts`), not `prompt.md` as the build plan sketches. Reason: `tsc -b` and the Dockerfile copy no assets, and this keeps the built CLI working on Windows with no extra build step. Update `docs/build-plan.md` wording accordingly.

### `packages/core` changes

```
src/analysis.ts        AnalysisPoint, PointSource, SupervisorAnalyzeOutput, Analysis          (new, versioned)
src/questionnaire.ts   Question (internal, client), Questionnaire (internal, client), Answer, Answers   (new, versioned)
src/plan.ts            SupervisorPlanOutput, PlanApproval, ApprovalReason                      (new, versioned)
src/build.ts           BuilderOutput, BuildReport, CiReport, CiCheck                           (new, versioned)
src/audit.ts           StepMeta, RunEvent, RunState, CostSummary, ArtifactEntry                (new, versioned)
src/project.ts         Project, ProjectVerifyConfig (brain/factory.json schema)                (new)
src/leak-filter.ts     findLeaks(), assertClientSafe()  (pure, a factory rule, so it lives beside Audience)
src/agent.ts           AgentRunner port and its request/result types, ToolGuard types          (new)
src/ports.ts           add ProjectRegistry, ProjectHost, RunLog, BrainReader, CommandRunner, RequesterChannel, Notifier
src/spec.ts            compatible extensions (section 3.6)
src/task.ts            add Task.language (section 3.1)
src/env.ts             add worktreesDir, factoryBrainDir, agentRunner, fakeScriptPath
src/index.ts           export the new modules
```

### `packages/adapters` additions

```
src/claude/claude-agent-runner.ts        the only file that imports @anthropic-ai/claude-agent-sdk (dynamic import)
src/claude/map-result.ts                 pure mapping from SDK messages to AgentRunResult (unit tested with literal messages)
src/fake/fake-agent-runner.ts            scripted runner for tests and key-free dry runs
src/git/local-git-project-host.ts        ProjectHost on local git (execFile "git", no shell)
src/git/git.ts                           small git exec helper with a fixed identity env
src/fs/fs-run-log.ts                     RunLog on <home>/runs with atomic writes and manifest
src/fs/file-brain-reader.ts              BrainReader over brain/ folders
src/process/local-command-runner.ts      CommandRunner (spawn, timeout, scrubbed env, output caps)
src/terminal/terminal-requester-channel.ts   questionnaire and plan approval prompts (node:readline/promises)
src/terminal/terminal-notifier.ts
src/sqlite/schema.ts                     migration 2: projects table
src/sqlite/sqlite-project-registry.ts    ProjectRegistry
package.json                             add "@anthropic-ai/claude-agent-sdk": "0.3.337" (exact pin), "@apptoria/hooks"
```

### `packages/cli` changes

```
src/run.ts             new commands: task, resume, cancel. Help text updated.
src/compose.ts         builds the orchestrator from RuntimeEnv (selects claude or fake runner)
src/task-command.ts    parses flags, registers the project, calls createTask + run
src/status.ts          show spent cost and branch when run.json exists (small)
```

### Repo-level

- `tsconfig.json`, `tsconfig.test.json`: add references for `hooks`, `machines`, `orchestrator` (order: core, hooks, machines, orchestrator, adapters, cli).
- `Dockerfile`: copy the three new `package.json` files and `dist` folders, and `brain/` to `/app/brain`. Verify `pnpm install --prod --ignore-scripts` still yields a usable SDK (it ships its binary through `optionalDependencies` per platform, so no postinstall should be needed; confirm during the PR).
- `.env.example`: document `APPTORIA_AGENT_RUNNER`, `APPTORIA_FAKE_SCRIPT`, `APPTORIA_BRAIN_DIR`.
- `docs/task-lifecycle.md`: note the `runs/` layout refinements from section 5.3, `Task.language`, and "any active state may go to `blocked`".
- `docs/build-plan.md`: `prompt.ts` instead of `prompt.md`.

### CLI behavior

```
apptoria task "<text>" --repo <path> [--kind feature|bugfix|chore|new_project] [--lang es|en]
                      [--project <id>] [--budget <usd>] [--no-input]
apptoria resume T-NNNN [--instructions "<text>"] [--no-input]
apptoria cancel T-NNNN
```

- `--repo` is resolved to an absolute path, must be a git repo with at least one commit. `projectId` defaults to the slugified folder name; if that id is already registered to a different path, fail and ask for `--project`.
- `--no-input`, or stdin not a TTY: the terminal channel returns `deferred`, the task parks in `awaiting_answers` or `plan_review`, the CLI prints `Run: apptoria resume T-NNNN` and exits 0.
- Exit codes: 0 when parked or at `reviewing`, 2 when `blocked`, 3 when `cancelled`, 1 on usage or internal error.

---

## 3. Schemas

All are zod 4. "Versioned" means `schemaVersion: z.literal(1)` and the file on disk is a contract. Model-facing "wire" schemas are plain (no refinements with transforms) so `z.toJSONSchema()` produces a schema the SDK accepts; envelope fields are stamped by code, never by the model.

Naming: questionnaire and answer JSON keep the snake_case keys documented in `docs/intake-questionnaire.md`. Everything else is camelCase like the existing core schemas.

### 3.1 Task (change)

Add `language: z.enum(["es", "en"]).default("en")`: the requester's language for questionnaires and client plans. Old rows parse through the default. Update the `Task` type in `docs/task-lifecycle.md`.

### 3.2 Analysis (versioned)

```ts
PointSource = z.discriminatedUnion("kind", [
  { kind: "user",       quote: string.min(1), answerTo?: /^Q\d+$/ },
  { kind: "brain",      layer: enum["factory","project"], path: /^brain\/[A-Za-z0-9._\-\/]+\.md$/, excerpt?: string },
  { kind: "standard",   name: string.min(1) },
  { kind: "assumption", questionId: /^Q\d+$/ },
  { kind: "question",   questionId: /^Q\d+$/ },
]);

AnalysisPoint = strictObject({
  id: /^P\d+$/,
  topic: string.min(1),                 // screens, data, roles, integrations, business_rules, copy, deadlines, stack, quality...
  statement: string.min(1),             // client-safe, task language
  resolution: string,                   // client-safe, task language; "" only when source.kind = "question"
  source: PointSource,                  // required: exactly one source by construction
  impact: enum["low","medium","high"],  // cost of getting it wrong
  areas: array(enum["data_model","auth","payments","infra","api","ui","copy","other"]),
  contradictsBrain?: { layer, path, explanation: string.min(1) },
  internalNote?: string,                // internal only
});

SupervisorAnalyzeOutput = strictObject({     // wire schema for outputFormat
  summary: string.min(1),                    // client-safe
  points: array(AnalysisPoint).min(1),
  questions: array(InternalQuestion),
  proposeClosing: boolean,
  closingNote?: string,                      // client-safe
});

Analysis = SupervisorAnalyzeOutput.extend({  // round-N/analysis.json
  schemaVersion: 1, audience: literal("internal"),
  taskId, tenantId, projectId, round: int.min(1), language, createdAt,
});
```

"A point without a source is rejected": `source` is a required discriminated union inside a strict object, so a missing or malformed source fails zod parsing and the step fails. Semantic checks are in section 5.2.

### 3.3 Questionnaire and answers (versioned)

```ts
QuestionOption = strictObject({ id: /^[a-z]$/, text: string.min(1) });

ClientQuestion = strictObject({
  id: /^Q\d+$/, topic: string.min(1), question: string.min(1), why_it_matters: string.min(1),
  type: enum["single","multiple"],
  options: array(QuestionOption).min(1),
  suggestion: array(string).min(1),          // option ids; exactly 1 when type = single
  free_text: strictObject({ label: string.min(1), hint?: string }),   // mandatory
  if_unanswered: string.min(1),
});

InternalQuestion = ClientQuestion.extend({
  internal_reason: string.min(1),            // what the factory did or did not know
  point_ids: array(/^P\d+$/).min(1),
  impact: enum["low","medium","high"],
});

InternalQuestionnaire = { schemaVersion: 1, audience: "internal", taskId, round, language,
                          questions: InternalQuestion[], proposeClosing, closingNote? }
ClientQuestionnaire   = strictObject({ schemaVersion: 1, audience: "client", taskId, round, language,
                          questions: ClientQuestion[], closingNote? })

Answer = strictObject({
  id: /^Q\d+$/,
  selection: array(string),
  free_text?: string,
  answered_by: enum["operator","user"],
  on_behalf_of?: enum["client"],
}).refine(selection.length > 0 || free_text?.trim())

Answers = { schemaVersion: 1, audience: "internal", taskId, round,
            answers: Answer[], unanswered: string[] /* question ids */, submittedAt }
```

Refinements (schema level): option ids unique, `suggestion` is a subset of option ids, `single` has exactly one suggestion. `validateAnswers(questionnaire, answers)` in code: every id exists, selection ids exist, `single` has at most one selection, `answers` and `unanswered` partition the question ids.

### 3.4 Plan approval (versioned)

```ts
ApprovalReason = enum["new_project","data_model","auth","payments","contradicts_brain",
                      "non_operator_requester","unanswered_assumptions"]

PlanApproval = {            // 00-analysis/approval.json (latest) and one line per decision in approvals.jsonl
  schemaVersion: 1, audience: "internal", taskId,
  planVersion: int.min(1), planSha256: string,     // sha256 of plan.internal.md
  required: boolean, reasons: ApprovalReason[],
  decision: enum["approved","auto","refine","cancelled"],
  comments?: string,
  decidedBy: string, role: enum["operator","user","system"], decidedAt,
}
```
Refine: `required === false` implies `decision === "auto"` and `role === "system"`; `refine` requires non-empty `comments`.

### 3.5 Build and verification (versioned)

```ts
BuilderOutput = strictObject({          // wire schema
  status: enum["completed","needs_clarification","failed"],
  summary: string.min(1),
  testsAdded: array(string),
  criteriaCovered: array({ criterionId: /^AC\d+$/, tests: array(string).min(1) }),
  scopeQuestions: array(string),
  notes?: string,
});

BuildReport = BuilderOutput.extend({    // 02-build/<Ik>-a<n>/build-report.json
  schemaVersion: 1, taskId, incrementId, attempt,
  branch, baseSha, headShaBefore, headShaAfter,
  commits: array({ sha, subject }),     // from git, never from the model
  filesChanged: array(string),          // from git
});

CiCheck = { name: enum["commit","install","lint","types","test"],
            status: enum["passed","failed","skipped"],
            command?: string, exitCode?: int, durationMs: int, outputTail: string /* max 8 KB */, reason?: string }

CiReport = { schemaVersion: 1, taskId, incrementId, attempt, headSha,
             commandsResolvedFrom: enum["brain","base","head","default"],
             checks: CiCheck[], passed: boolean }   // refine: passed === no check failed
```

### 3.6 Spec (compatible extension of the existing `SpecSchema`)

Add optional or defaulted fields only, so v1 stays v1:

- `IncrementSchema.description: z.string().optional()` (what to build in that increment).
- `AcceptanceCriterionSchema.pointIds: z.array(z.string()).default([])` (traceability to analysis points).
- `SpecSchema.sensitiveAreas: z.array(z.enum(["data_model","auth","payments"])).default([])`.
- `SpecSchema.contradictsBrain: z.array({ layer, path, explanation }).default([])`.
- `SpecSchema.language: z.enum(["es","en"]).optional()`.

`SupervisorPlanOutput` (wire) = `SpecSchema.omit({ schemaVersion, taskId })`. Code adds a semantic check (`validateSpec`): criterion ids unique, every `increments[].criteria` id exists, every criterion belongs to at least one increment, increment ids unique and in order.

### 3.7 Audit (versioned)

```ts
StepMeta = {                 // meta.json
  schemaVersion: 1, taskId, tenantId, projectId,
  step: enum["normalize","analyze","plan","build"],
  machine: MachineSchema, mode?: string, round?: int, incrementId?: string, attempt: int,   // attempt of this step
  model: string,                       // requested
  modelsUsed: string[],                // keys of SDK modelUsage
  fallback?: { from: string, to: string, reason: enum["refusal","unavailable"], category?: string },
  promptVersion: string,
  startedAt, finishedAt, durationMs,
  tokens: { input, output, cacheRead, cacheCreation },
  costUsd: number,
  numTurns: int,
  result: enum["success","invalid_output","refusal","budget_exceeded","max_turns","error"],
  error?: string,
  deniedToolCalls: int,
}

RunEvent = {                 // events.jsonl, one JSON per line
  schemaVersion: 1, at, taskId, tenantId, projectId,
  type: enum["transition","step_started","step_finished","hook_denied","notice"],
  from?: TaskState | null, to?: TaskState,
  step?: string, machine?: Machine, costUsd?: number, note?: string, data?: record(unknown),
}

RunState = {                 // run.json, the resume cursor
  schemaVersion: 1, taskId, tenantId, projectId,
  workspace?: { path, branch, baseRef, baseSha },
  round: int,                          // last started analysis round, 0 before the first
  roundStatus: enum["none","open","analyzed","answered","planned"],
  planVersion: int,                    // 0 until the first plan
  pendingFeedback?: string,            // "keep refining" comments or Operator instructions not yet consumed by analyze
  operatorInstructions?: string,       // for the builder after an unblock
  incrementIndex: int, attempt: int,   // build cursor: increments[incrementIndex], attempt 1..maxCiAttempts
  lastCiFailure?: string,              // path of the ci-report the next builder attempt must fix
  blockedFrom?: TaskState,
}

CostSummary = {              // cost.json, rewritten after every agent step
  schemaVersion: 1, taskId, budgetUsd, totalUsd, supervisorUsd,
  byMachine: record(Machine, number), activeDurationMs,
}

ArtifactEntry = { path, audience: Audience, sha256, bytes, createdAt }   // manifest.jsonl, one per write
```

`manifest.jsonl` is how every artifact, including Markdown and transcripts, carries `audience`.

---

## 4. Ports and adapters

### 4.1 AgentRunner (`packages/core/src/agent.ts`)

```ts
export type ToolCall = { tool: string; input: unknown; cwd: string; agentId?: string };
export type GuardDecision =
  | { decision: "allow" }
  | { decision: "deny"; ruleId: string; reason: string };
export type ToolGuard = (call: ToolCall) => GuardDecision | Promise<GuardDecision>;

export type AgentSystemPrompt =
  | { kind: "custom"; text: string }
  | { kind: "coding_agent"; append: string };      // SDK preset claude_code + append

export type AgentRunRequest = {
  machine: Machine;
  mode?: string;                                   // "analyze" | "plan"
  tenantId: string; projectId: string; taskId: string;
  model: string; fallbackModel?: string; effort?: Effort;
  maxBudgetUsd: number;                            // already min(machine cap, task remaining)
  maxTurns?: number;
  systemPrompt: AgentSystemPrompt;
  prompt: string;
  cwd: string;
  additionalDirectories?: string[];
  tools: string[];                                 // the only built-in tools that exist for this run
  guard: ToolGuard;                                // mandatory; runs before every tool call
  outputSchema: Record<string, unknown>;           // JSON Schema from z.toJSONSchema(wire schema)
  env?: Record<string, string>;                    // extra env for the agent process (git identity)
  onMessage?: (line: string) => void;              // transcript sink, one JSON line per message
  signal?: AbortSignal;
};

export type AgentRunResult = {
  outcome: "success" | "refusal" | "budget_exceeded" | "max_turns" | "invalid_output" | "error";
  structuredOutput?: unknown;                      // present on success; NOT yet zod validated
  text?: string;
  costUsd: number;
  tokens: { input: number; output: number; cacheRead: number; cacheCreation: number };
  modelUsage: Record<string, { costUsd: number; input: number; output: number }>;
  requestedModel: string;
  modelsUsed: string[];
  fallback?: { from: string; to: string; reason: "refusal" | "unavailable"; category?: string };
  durationMs: number; numTurns: number;
  deniedToolCalls: { tool: string; ruleId: string; reason: string }[];
  errors: string[];
};

export interface AgentRunner { run(request: AgentRunRequest): Promise<AgentRunResult>; }
```

The port never exposes SDK types. `guard` is a plain function so the same policy runs under the fake runner.

### 4.2 Other ports (`packages/core/src/ports.ts`)

```ts
export type ProjectRef = { tenantId: string; projectId: string };
export type Project = ProjectRef & { location: string; createdAt: string };   // local path now, repo URL later

export interface ProjectRegistry {
  upsert(project: Omit<Project, "createdAt">): Promise<Project>;   // throws if id exists with another location
  get(ref: ProjectRef): Promise<Project | undefined>;
}

export type Workspace = { path: string; branch: string; baseRef: string; baseSha: string };

export interface ProjectHost {
  inspect(project: Project): Promise<{ defaultBranch: string; headSha: string }>;   // throws if not a repo or no commits
  ensureWorkspace(project: Project, input: { taskId: string; branch: string }): Promise<Workspace>;   // idempotent
  head(ws: Workspace): Promise<{ sha: string; clean: boolean; dirtyFiles: string[] }>;
  commitsSince(ws: Workspace, sinceSha: string): Promise<{ sha: string; subject: string }[]>;
  changedFiles(ws: Workspace, fromSha: string): Promise<string[]>;
  readFileAt(project: Project, ref: string, path: string): Promise<string | undefined>;   // git show ref:path
  branchSha(project: Project, branch: string): Promise<string | undefined>;               // tripwire
  removeWorkspace(project: Project, ws: Workspace, opts: { deleteBranchIfEmpty: boolean }): Promise<void>;
}

export type TaskRef = { tenantId: string; taskId: string };
export interface RunLog {
  writeJson(ref: TaskRef, path: string, value: unknown, audience: Audience): Promise<void>;   // atomic, appends manifest
  writeText(ref: TaskRef, path: string, text: string, audience: Audience): Promise<void>;
  readJson(ref: TaskRef, path: string): Promise<unknown | undefined>;
  readText(ref: TaskRef, path: string): Promise<string | undefined>;
  appendLine(ref: TaskRef, path: string, line: string): Promise<void>;       // events.jsonl, transcript.jsonl
  list(ref: TaskRef, prefix: string): Promise<string[]>;                     // relative paths, forward slashes
  acquireLock(ref: TaskRef): Promise<{ release(): Promise<void> } | undefined>;   // undefined if another live process holds it
}

export type BrainLayer = "factory" | "project";
export type BrainDoc = { layer: BrainLayer; path: string; text: string };         // path like "brain/product.md"
export type BrainDecision = { layer: BrainLayer; path: string; id: string; title: string; status: string; tags: string[]; decision: string };
export type BrainSnapshot = { core: BrainDoc[]; decisions: BrainDecision[]; others: { layer: BrainLayer; path: string }[] };
export interface BrainReader {
  snapshot(input: { factoryBrainDir: string; projectRoot: string }): Promise<BrainSnapshot>;
  exists(input: { factoryBrainDir: string; projectRoot: string }, layer: BrainLayer, path: string): Promise<boolean>;
}

export interface CommandRunner {
  run(input: { cwd: string; command: string; timeoutMs: number; env?: Record<string, string> }):
    Promise<{ exitCode: number | null; output: string; durationMs: number; timedOut: boolean }>;
}

export type QuestionnairePrompt = { task: Task; questionnaire: InternalQuestionnaire };
export type PlanPrompt = { task: Task; planInternalMd: string; approval: { required: boolean; reasons: ApprovalReason[] } };
export interface RequesterChannel {
  askQuestionnaire(p: QuestionnairePrompt): Promise<{ kind: "answered"; answers: Answer[]; unanswered: string[] } | { kind: "deferred" }>;
  reviewPlan(p: PlanPrompt): Promise<{ kind: "decided"; decision: "approved" | "refine" | "cancelled"; comments?: string } | { kind: "deferred" }>;
}

export interface Notifier { notify(n: { taskId: string; level: "info" | "warn" | "blocked"; message: string }): Promise<void>; }
```

Why `RequesterChannel` returns `deferred`: in phases 2 and 3 answers arrive asynchronously (portal, Operator entering Client answers), so the channel always defers and the answers come in through `orchestrator.submitAnswers()` and `orchestrator.decidePlan()`. The terminal adapter is just the synchronous special case. No redesign later.

`RuntimeEnv` additions: `worktreesDir` (`<home>/worktrees`), `factoryBrainDir` (`APPTORIA_BRAIN_DIR`, default the `brain/` folder next to the installed factory, resolved in the CLI like the config path), `agentRunner` (`APPTORIA_AGENT_RUNNER`, `claude` default or `fake`), `fakeScriptPath` (`APPTORIA_FAKE_SCRIPT`).

### 4.3 ClaudeAgentRunner (the only code that needs a key)

`await import("@anthropic-ai/claude-agent-sdk")` inside `run()` so tests and CI never load it. If `ANTHROPIC_API_KEY` is missing in the environment, throw before importing with a message that names the variable and the fake runner alternative.

Mapping to `query({ prompt, options })`, exact `Options` field names:

| Options field | Value |
|---|---|
| `model`, `fallbackModel`, `effort`, `maxBudgetUsd`, `maxTurns`, `cwd`, `additionalDirectories` | from the request |
| `tools` | `request.tools` (base set; `[]` for the normalizer). Removes Task/Agent, WebFetch, WebSearch, and everything not listed. |
| `allowedTools` | same list (auto-allow; the hook is the gate) |
| `permissionMode` | `"dontAsk"` |
| `permissionPrompts` | `"none"` |
| `hooks` | `{ PreToolUse: [{ hooks: [cb], onFailure: "block" }] }`, no `matcher` so it sees every tool |
| `outputFormat` | `{ type: "json_schema", schema: request.outputSchema }` |
| `systemPrompt` | `request.systemPrompt.text` for custom; `{ type: "preset", preset: "claude_code", append }` for the builder |
| `settingSources` | `[]` (no user, project, or local settings; no CLAUDE.md from the product repo) |
| `strictMcpConfig` | `true`; no `mcpServers` |
| `persistSession` | `false` |
| `env` | explicit allowlist, because `env` replaces the process environment: `PATH`, `HOME`, `USERPROFILE`, `APPDATA`, `LOCALAPPDATA`, `SystemRoot`, `ComSpec`, `PATHEXT`, `TEMP`, `TMP`, `TMPDIR`, `LANG`, `LC_ALL`, `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, `ANTHROPIC_API_KEY`, plus `request.env`, plus `CLAUDE_AGENT_SDK_CLIENT_APP=apptoria/<version>` |
| `abortController` | wired to `request.signal` |

The key is read from `process.env` at call time, passed only through `Options.env`, never written to a file, a log, `meta.json`, or a transcript.

Hook callback: receives `PreToolUseHookInput` (`hook_event_name: "PreToolUse"`, `tool_name`, `tool_input`, `tool_use_id`, plus `cwd` and `agent_id` from `BaseHookInput`). It calls `request.guard({ tool: tool_name, input: tool_input, cwd, agentId: agent_id })`.

- allow: return `{}`. Do not return `permissionDecision: "allow"`, so normal permission evaluation still applies.
- deny: return `{ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "<ruleId>: <reason>" } }` and record it in `deniedToolCalls`.
- If the guard throws, rethrow: `onFailure: "block"` blocks the tool call. The types state the query fails at startup on a Claude Code that does not support `onFailure`, which is the fail-closed behavior we want.

Message handling while iterating the `Query`:

- Every message: `request.onMessage?.(JSON.stringify(msg))`.
- `type: "system"`, `subtype: "model_refusal_fallback"`: set `fallback = { from: original_model, to: fallback_model, reason: "refusal", category: api_refusal_category }`.
- `type: "system"`, `subtype: "model_refusal_no_fallback"`: remember `refused = true`.
- `type: "result"` (`SDKResultMessage`):
  - `subtype: "success"` and `is_error === false`: `outcome = "success"`, `structuredOutput = structured_output`, `text = result`. If `structured_output` is undefined: `invalid_output`.
  - `subtype: "success"` with `is_error === true`, or `refused`, or `stop_reason === "refusal"`: `outcome = "refusal"` when refused, else `"error"`.
  - `error_max_budget_usd` -> `budget_exceeded`; `error_max_turns` -> `max_turns`; `error_max_structured_output_retries` -> `invalid_output`; `error_during_execution` -> `error` with `errors`.
  - Always: `costUsd = total_cost_usd`; tokens summed over `modelUsage` values (`inputTokens`, `outputTokens`, `cacheReadInputTokens`, `cacheCreationInputTokens`, `costUSD`); `modelsUsed = Object.keys(modelUsage)`; `durationMs = duration_ms`; `numTurns = num_turns`. Use `modelUsage`, not `usage` (the types say `usage` is main loop only).
  - If `modelsUsed` contains the fallback model and no refusal message was seen, set `fallback.reason = "unavailable"`.

Refusal fallback, both layers: the SDK is given `fallbackModel` and may retry on its own (it then emits `model_refusal_fallback`). If the result still comes back as `outcome: "refusal"`, `runMachine` reruns the step once with `model = fallbackModel` and no `fallbackModel`, and records `fallback` in `StepMeta`. This satisfies decision 0012 regardless of how the SDK behaves without a dialog handler.

### 4.4 FakeAgentRunner

```ts
type FakeHandler = (req: AgentRunRequest, call: number) => Promise<Partial<AgentRunResult> & { structuredOutput?: unknown }> ;
new FakeAgentRunner({ handlers: { normalizer?, "supervisor:analyze"?, "supervisor:plan"?, builder? }, defaultCostUsd?: number })
```

- Handlers are selected by `machine` or `machine:mode`; a handler may be an array consumed in order (round 1, round 2...).
- A handler can perform side effects in `req.cwd` (write files, `git add`, `git commit` through the shared git helper). Helper `fakeToolCalls(req, calls)` runs each simulated call through `req.guard` and applies it only when allowed, so tests prove the guard is wired into the builder request.
- Records every request (`runner.requests`) for assertions on prompts, tools, caps, and models.
- Missing handler: throws (a test bug should be loud).
- JSON mode for key-free CLI runs (`APPTORIA_AGENT_RUNNER=fake`, `APPTORIA_FAKE_SCRIPT=<file>`): `{ "normalizer": [out...], "supervisor:analyze": [out...], "supervisor:plan": [out...], "builder": [{ "files": { "<rel path>": "<content>" }, "commit": "<message>", "output": {...} }] }`. Keep it to exactly that.

### 4.5 Other adapters

- `LocalGitProjectHost`: `execFile("git", args, { cwd })`, never a shell. Workspace path: `<worktreesDir>/<tenantId>/<projectId>/<taskId>`, outside the product repo. `ensureWorkspace`: `git worktree add -b <branch> <path> <defaultBranch>`; if the path and branch already exist, return them. `defaultBranch`: `main` if `refs/heads/main` exists, else the branch checked out in the main working tree. Never checks out, commits to, or moves the default branch.
- `FsRunLog`: files under `<runsDir>/<taskId>/` (single tenant folder in phase 1; the tenant is in every JSON). Atomic write is temp file plus rename. Lock is `<run>/.lock` created with `wx`, containing the pid; a lock whose pid is not alive is stale and replaced.
- `FileBrainReader`: reads `product.md`, `architecture.md`, `conventions.md`, `security.md`, `glossary.md` from each layer (missing files skipped). Parses each `decisions/*.md` header (`# NNNN. Title`, `- Status:`, `- Tags:`, first paragraph under `## Decision`). A product repo with no `brain/` gives an empty project layer. The project layer is read from the task workspace (committed content only).
- `LocalCommandRunner`: `spawn(command, { shell: true, cwd })` (needed for `pnpm.cmd` on Windows; commands come from repo config, never from model output), kills the process tree on timeout, caps captured output at 1 MB, and passes a scrubbed env: the same allowlist as above minus every `ANTHROPIC_*` variable.
- `TerminalRequesterChannel`: section 5.4.
- `SqliteProjectRegistry`: migration 2 adds `projects (tenant_id, project_id, location, created_at, PRIMARY KEY (tenant_id, project_id))`. Shares the database file with `SqliteTaskStore`.

---

## 5. Orchestrator flow

### 5.1 Public API (transport agnostic)

```ts
createOrchestrator(deps: {
  store: TaskStore; projects: ProjectRegistry; host: ProjectHost; runLog: RunLog; brain: BrainReader;
  agents: AgentRunner; commands: CommandRunner; channel: RequesterChannel; notifier: Notifier;
  config: FactoryConfig; env: RuntimeEnv; now?: () => Date;
})
  .createTask(input: { text, project: Project, kind?, language?, budgetUsd?, requestedBy }): Promise<TaskRecord>
  .run(tenantId, taskId): Promise<TaskRecord>            // drive until parked or terminal
  .submitAnswers(tenantId, taskId, answers, unanswered): Promise<void>     // awaiting_answers -> analyzing
  .decidePlan(tenantId, taskId, { decision, comments, decidedBy, role }): Promise<void>
  .unblock(tenantId, taskId, instructions?): Promise<void>
  .cancel(tenantId, taskId, by): Promise<void>
```

`run()` takes the task lock, then loops: read state from SQLite, call the handler, repeat. It stops on `reviewing`, `blocked`, `cancelled`, or when the channel defers. Every state change goes through `move(from, to, note)`, which calls `TaskStore.transition(tenantId, id, expected, to, note)`; an `undefined` return (someone else moved it) aborts the run. `move` also appends a `transition` `RunEvent`.

`ALLOWED_TRANSITIONS` (code, tested): the edges of the diagram in `docs/task-lifecycle.md`, plus `{analyzing, plan_ready, building, verifying} -> blocked`, `blocked -> {analyzing, building}`, and `<any non terminal> -> cancelled`.

Ordering rule that makes resume safe: write artifacts, then update `run.json`, then transition. Every handler starts by checking whether its output for the current cursor already exists and is valid; if so it skips straight to the transition.

### 5.2 State by state

**Intake (before any state).** `createTask`:
1. Run the normalizer (`tools: []`, `noToolsPolicy`) on the raw text. Output `{ title, kind, description, language }`. CLI flags override `kind` and `language`.
2. If the normalizer fails twice (invalid output or error), fall back deterministically: title is the first 80 characters, kind is `--kind` or `feature`, language is `--lang` or `en`. Intake never blocks.
3. `TaskStore.create` with `source: "manual"`, `priority: "normal"`, `previews: defaultPreviewConfig(kind)`, `budgetUsd` from `--budget` or `limits.taskBudgetUsd`, `requestedBy: env.operator`, `tenantId: env.tenantId`.
4. Write `task.json`, `intake/{input.json,output.json,meta.json}`, initial `run.json`. The normalizer cost counts against the task.

**queued -> analyzing.** `move("queued", "analyzing")`. Then `host.ensureWorkspace` (branch `taskBranchName(id, title)`), saved in `run.json`. Decision: the worktree is created here, not at build time, so the Supervisor reads a clean checkout that contains no untracked files such as the Operator's `.env`.

**analyzing.**
1. Budget gate (section 5.5).
2. If `roundStatus` is `none`, `answered`, or `pendingFeedback` is set: start round `N = round + 1`. Write `00-analysis/round-N/input.json` (task, all earlier rounds' points, questions, and answers, `pendingFeedback`, brain index). Set `roundStatus: "open"`.
3. Run Supervisor analyze (`cwd` is the workspace, `additionalDirectories: [factoryBrainDir]`, `tools: ["Read","Glob","Grep"]`, `supervisorPolicy`). Validation, in order:
   - zod parse of `SupervisorAnalyzeOutput`.
   - `validateAnalysis` (code): point ids and question ids unique; question ids not reused from earlier rounds; every `question` point references a question in this output and every question's `point_ids` exist and point back; every `assumption` point references a question asked in an earlier round that is in that round's `unanswered`; a question answered earlier may not be asked again; every `brain` source and every `contradictsBrain` path exists through `BrainReader.exists(layer, path)`; `resolution` non-empty unless the source is `question`; if `N >= 3` and there are questions, `proposeClosing` must be true.
   - Leak filter over the client-facing fields (`summary`, `closingNote`, each point's `statement` and `resolution`, every `ClientQuestion` field).
   - `user` quotes are compared (whitespace and case folded) with the task description and earlier answers; a miss is recorded as a warning event, not a failure. Reason: paraphrased quotes would make the step flaky and the brain path check is the mandatory one.
4. Any failure: one retry with the error list appended to the prompt. A second failure: `blocked` with the errors in the note.
5. Write `round-N/analysis.json`, `questionnaire.internal.json`, `questionnaire.json` (through `writeClientArtifact`), `meta.json`. Set `roundStatus: "analyzed"`, clear `pendingFeedback`.
6. Questions present: `move("analyzing", "awaiting_answers", "<n> questions, round <N>")`.
7. No questions: run Supervisor plan in the same state. Validate with zod, `validateSpec`, brain path existence for `contradictsBrain`, and the leak filter over `goal`, `stack`, `scope`, `outOfScope`, criterion texts, increment titles and descriptions. Same retry rule. Then write `01-spec/{input.json,spec.json,output.md,meta.json}`, increment `planVersion`, render and write `00-analysis/plan.internal.md` and `plan.md`, set `roundStatus: "planned"`, `move("analyzing", "plan_ready")`.

**awaiting_answers.** Spends nothing. `channel.askQuestionnaire`. `deferred`: stop the loop. `answered`: `submitAnswers` validates with `validateAnswers`, writes `round-N/answers.json`, sets `roundStatus: "answered"`, `move("awaiting_answers", "analyzing")`. Unanswered questions become `assumption` points in the next analysis; the code check above enforces that link.

**plan_ready.** `reasons = planApprovalReasons(...)` (pure code):

| Reason | Condition |
|---|---|
| `new_project` | `task.kind === "new_project"` |
| `data_model`, `auth`, `payments` | in `spec.sensitiveAreas`, or in any point's `areas`, or an `affectedFiles` path matches the code patterns: data model `/(^|\/)(migrations?|prisma|drizzle)\//i`, `/schema\.(prisma|sql)$/i`, `/\.sql$/i`; auth `/(auth|login|session|password|oauth|jwt)/i`; payments `/(payment|billing|invoice|stripe|checkout)/i`. Code can only add reasons. |
| `contradicts_brain` | `spec.contradictsBrain` non-empty or any point has `contradictsBrain` |
| `non_operator_requester` | `task.requestedBy !== env.operator` |
| `unanswered_assumptions` | any point with `source.kind === "assumption"` and `impact` medium or high |

No reasons: write `approval.json` (`required: false`, `decision: "auto"`, `role: "system"`), print the plan for information, `move("plan_ready", "building")`. Otherwise `move("plan_ready", "plan_review", reasons.join(", "))`.

**plan_review.** `channel.reviewPlan`. `deferred`: stop.
- `approved`: write `approval.json` and append to `approvals.jsonl`; reset the build cursor (`incrementIndex: 0`, `attempt: 1`); `move("plan_review", "building")`.
- `refine` with comments: record the decision, set `pendingFeedback`, `move("plan_review", "analyzing", "keep refining")`.
- `cancelled`: record, `move("plan_review", "cancelled")`, `host.removeWorkspace(..., { deleteBranchIfEmpty: true })`.

**building.** For `increment = spec.increments[incrementIndex]` and `attempt`:
1. Budget gate. Folder `02-build/<Ik>-a<n>/`.
2. Record `headShaBefore` and `mainSha = host.branchSha(project, defaultBranch)`.
3. Write `input.json`; run the builder (`cwd` workspace, tools `["Read","Write","Edit","Glob","Grep","Bash"]`, `builderPolicy`, transcript sink to `transcript.jsonl`, env with the git identity `GIT_AUTHOR_NAME`/`GIT_COMMITTER_NAME = "ApptorIA Builder"`, `GIT_AUTHOR_EMAIL`/`GIT_COMMITTER_EMAIL = "builder@apptoria.invalid"`).
4. Tripwire: if `host.branchSha(defaultBranch) !== mainSha`, `blocked` with `Security: the default branch moved during the build` and a `hook_denied` style security event. Nothing else proceeds.
5. Compose `BuildReport` with commits and changed files from git; write `build-report.json` and `meta.json`.
6. Outcomes: `needs_clarification` -> `blocked` with the questions. Runner `budget_exceeded` -> `blocked`. `deniedToolCalls.length >= 10` in one run -> `blocked` ("repeated hook blocks"). Invalid output after the retry rule -> counts as a failed attempt (go to verifying anyway so the commit and test evidence is recorded). Otherwise `move("building", "verifying")`.

**verifying.** Folder `03-verify/<Ik>-a<n>/`.
1. `commit` check (code): HEAD advanced past `headShaBefore` of attempt 1 of this increment, and the tree is clean. Failure text tells the builder to commit.
2. Discover commands (section 7.4), run `install` when needed, then `lint`, `types`, `test`. All run even if one fails, so the builder gets the whole picture. Full output goes to `<check>.log`, the tail into `ci-report.json`.
3. Passed and more increments: `incrementIndex++`, `attempt = 1`, `move("verifying", "building", "increment <Ik> green")`.
4. Passed and last increment: `move("verifying", "reviewing", "Verified. Ready for review (reviewers arrive in milestone 2). Branch <branch>")`. The loop stops. This is the M1 success end state.
5. Failed and `attempt < limits.maxCiAttempts`: `attempt++`, `lastCiFailure` set, `move("verifying", "building", "CI failed, attempt <n>")`.
6. Failed at the limit: `move("verifying", "blocked", "CI failed 3 times: <first failing check and last lines>")`, notify.

**blocked.** `run.json.blockedFrom` is set by every move into `blocked`. `apptoria resume T-NNNN` on a blocked task requires `--instructions` (or prompts for them on a TTY). `unblock`: if an approved plan exists and `blockedFrom` is `building` or `verifying`, store `operatorInstructions`, reset `attempt = 1`, `move("blocked", "building")`. Otherwise store them as `pendingFeedback` and `move("blocked", "analyzing")`. Budget-blocked tasks will block again immediately; that is the deferred budget extension.

**cancelled.** `apptoria cancel` from any non-terminal state. Worktree removed; the branch is kept if it has commits.

### 5.3 What is persisted where

SQLite: `tasks` (state, note), `task_events`, `projects`. Disk, under `<APPTORIA_HOME>/runs/T-NNNN/`:

```
task.json  run.json  cost.json  events.jsonl  manifest.jsonl  .lock
intake/            input.json  output.json  meta.json
00-analysis/
  round-N/         input.json  analysis.json  questionnaire.internal.json  questionnaire.json
                   answers.json  meta.json  [meta.attempt-K.json]  transcript.jsonl
  plan.internal.md  plan.md  approval.json  approvals.jsonl
01-spec/           input.json  spec.json  output.md  meta.json  transcript.jsonl
02-build/<Ik>-a<n>/  input.json  build-report.json  transcript.jsonl  meta.json
03-verify/<Ik>-a<n>/ ci-report.json  lint.log  types.log  test.log  install.log
```

Differences from the documented layout, all additive: per increment and attempt subfolders under `02-build` and `03-verify`, `intake/`, `run.json`, `cost.json`, `manifest.jsonl`, `spec.json` beside `output.md`. `meta.json` holds the final attempt of a step; earlier attempts of the same step are `meta.attempt-K.json`. Worktrees live in `<APPTORIA_HOME>/worktrees/`. Nothing is ever written inside the product repo except the builder's commits on the task branch.

Decision: the resume cursor is `run.json` on disk, lifecycle state stays in SQLite. Reason: it avoids widening the `TaskStore` port in M1, and `RunLog` is itself a port, so phase 2 can put both in Postgres or object storage.

### 5.4 Terminal channel behavior

Questionnaire (internal version, since the Operator answers in phase 1): for each question show topic, question, `why_it_matters`, `internal_reason`, lettered options with the suggestion marked, then two prompts: `Choice [<suggestion>] (letters, or - to leave unanswered):` and `Details (optional):`. Enter on the first prompt takes the suggestion; `-` with no details leaves it unanswered and prints `if_unanswered`. `answered_by: "operator"`, no `on_behalf_of`. When `proposeClosing` is true, first ask `Close with the suggested assumptions? [y/N]`; `y` leaves every question unanswered.

Plan review: print `plan.internal.md` and the approval reasons, then `[a]pprove, [r]efine, [c]ancel:`; `r` asks for comments (required).

Both return `deferred` when input is not a TTY or `--no-input` was passed. The adapter takes injected input and output streams so tests can script it.

### 5.5 Budget, limits, retries

- `spent = sum of costUsd over every meta*.json` in the run (derived, so it survives restarts). `remaining = task.budgetUsd - spent`.
- Before every agent step: if `remaining < 0.01`, `blocked` with `Budget exhausted: spent $X of $Y`. Otherwise the run's `maxBudgetUsd = min(config.machines[m].maxBudgetUsd, remaining)`, enforced by the SDK (`Options.maxBudgetUsd`, result `error_max_budget_usd`).
- After every agent step: write `meta.json`, rewrite `cost.json` (`supervisorUsd` is the sum for machine `supervisor`, tracked separately per decision 0012), emit `step_finished`.
- Active duration: sum of `durationMs` over metas plus verification durations; over `limits.maxTaskDurationMinutes` means `blocked`. Waiting time is not counted.
- Agent step retry rule (in `runMachine`): at most 2 attempts per step for invalid output or validation failure, the second with the errors appended. A refusal rerun on the fallback model does not count as one of the 2. Runner `error` is retried once.
- Loops: analysis rounds unlimited (the requester decides) with `proposeClosing` enforced from round 3; CI attempts `limits.maxCiAttempts` (3) per increment.

---

## 6. Prompt outlines

Each `prompt.ts` exports a builder function and `PROMPT_VERSION`. Common system prompt blocks, assembled by code:

- `<brain>`: `renderBrainContext(snapshot)`. For each layer: the full text of the core files, then a decisions index line per entry (`layer | path | status | tags | one line decision`), then other paths. Project entries override factory entries except the factory `security.md`. The factory brain is readable at `additionalDirectories[0]`; the project brain is in the workspace.
- `<rules>`: output only the structured result; the brain rule from `docs/brain.md` ("before proposing a technology, pattern, or structure, check the brain; if you contradict an accepted decision, say so in the output instead of continuing"); never read secrets; you cannot run the next step, only solve this one.

### Normalizer (Haiku, no tools)

Input: raw CLI text. Instructions: produce a title of at most 80 characters in English, the kind (`feature`, `bugfix`, `chore`, `new_project`), a cleaned description that keeps the original language and every detail, and the language of the text (`es` or `en`). Do not add requirements.

### Supervisor, analyze mode

System: role (owns this product's scope, read-only), brain block, factory standards list (secure login, responsive design, server-side validation, parameterized queries, basic accessibility, bilingual es/en by default; each with a stable `name`), rules.

User prompt: task JSON; round number; earlier points; earlier questions with their answers and the unanswered ones; refinement comments or Operator instructions if any.

Key instructions:
1. Break the requirement into concrete points (screens, data, roles, integrations, business rules, copy, deadlines, stack, quality). Inspect the repository before deciding.
2. Give each point exactly one source, in priority order: `user` (with the quote), `brain` (with layer and exact path taken from the index; open the entry with Read before citing it), `standard` (with the name), `assumption` (only for a question asked earlier and left unanswered; apply its suggestion), `question`.
3. Ask only if all three hold: the requester, the brain, and the standards do not resolve it; the answer changes what gets built (data, screens, permissions, integrations, cost, or timeline); and getting it wrong is expensive to fix later. Do not ask what has an obvious standard answer, and do not ask about cosmetic details unless the requester raised them.
4. Each question: single or multiple, at least one option, a suggestion, a free text label, `if_unanswered`, `why_it_matters` written for the requester, and `internal_reason` describing what the factory knew and did not know. Group by topic, highest impact first. New question ids continue from the last one used. Never repeat an answered question; if a free text answer is ambiguous, ask a new, narrower one. Free text wins over a selection when they conflict.
5. From round 3 on, if anything is still open, set `proposeClosing: true`, keep only questions that still change what gets built, and make every `if_unanswered` an explicit assumption so the requester can close in one step.
6. Set `impact` and `areas` honestly; set `contradictsBrain` when the requester's request conflicts with an accepted decision.
7. `statement`, `resolution`, `summary`, `closingNote`, and every question field are client-facing: write them in the task language as project decisions, and never mention the brain, file paths, decision numbers, sources, or how the factory works. Internal remarks go only in `internalNote` and `internal_reason`.

### Supervisor, plan mode

Runs only when the analysis has zero questions. Input: the final analysis, the task, the brain block.

Key instructions: write the spec from the points and nothing else; choose the stack with a client-safe reason (existing codebase first, then the product brain, then the default web stack); verifiable acceptance criteria, each with `checkedBy` and the `pointIds` it covers; split into usable increments in build order, each listing its criteria and a short description, every criterion in at least one increment, small tasks get exactly one increment; list `affectedFiles` from the repository; declare `sensitiveAreas` and `contradictsBrain`; same client-safe writing rule for all text fields.

### Builder (Opus, coding preset plus appended instructions)

Append: brain block (conventions emphasized), then:
- You implement one increment of an approved spec in this worktree. Do not change scope. If the spec cannot be implemented as written, stop and return `needs_clarification` with the questions.
- TDD: write a failing test for each acceptance criterion of this increment, make it pass with minimal code, refactor.
- Commit your work on the current branch with Conventional Commits that include the task id (`feat(T-0042): ...`). Leave the tree clean.
- Never push, merge, rebase, switch branches, touch `brain/`, read secret files, or use the network beyond the package manager. These are blocked by the factory and repeated attempts stop the task.
- The factory will run these exact commands after you finish: `<lint>`, `<types>`, `<test>`. Run them yourself first.

User prompt: spec JSON, the current increment (id, title, description, criteria texts), summaries of increments already done, Operator instructions if any, and on a retry the failing checks with their output tails plus "fix these failures; do not weaken or delete tests to make them pass".

---

## 7. Hook rules

Implemented as `evaluateToolCall(policy, call)` in `packages/hooks`. Evaluation is deny by default: a call is allowed only if a rule explicitly allows it and no deny rule matches. Any exception inside the evaluator yields deny.

### 7.1 Rules for every policy

| # | Tool | Pattern | Decision |
|---|---|---|---|
| G1 | any tool not in the policy's tool list (including MCP tools, Task/Agent, WebFetch, WebSearch) | name | deny |
| G2 | Read, Write, Edit, NotebookEdit, Glob, Grep | target path matches a secret pattern (7.3) | deny |
| G3 | Read, Glob, Grep | resolved path outside the policy's read roots | deny |
| G4 | any | input missing or of the wrong shape | deny |

Path fields: `file_path` (Read, Write, Edit), `notebook_path` (NotebookEdit), `path` (Glob, Grep; absent means `cwd`). Grep `glob` and Glob `pattern` are also checked against secret patterns and against `..` escapes. Paths are resolved with the realpath of the nearest existing parent, so a symlink cannot escape a root.

### 7.2 Policies

**Supervisor** (`tools: Read, Glob, Grep`; read roots: the workspace and the factory brain dir): G1 to G4 only. Every write tool and Bash is denied by G1.

**Normalizer**: no tools; everything denied.

**Builder** (`tools: Read, Write, Edit, Glob, Grep, Bash`; read root: the workspace; write root: the workspace):

| # | Tool | Pattern | Decision |
|---|---|---|---|
| B1 | Write, Edit | resolved path outside the worktree | deny |
| B2 | Write, Edit | path under `.git/` | deny |
| B3 | Write, Edit | path under `brain/` (covers `brain/decisions/`; only the brain writer may change the brain) | deny |
| B4 | Bash | contains `$(`, a backtick, `<(`, `>(`, `<<`, or unbalanced quotes | deny |
| B5 | Bash | any segment whose program is not in the allowlist | deny |
| B6 | Bash | `git` with a subcommand outside the allowed set, or any of: `push`, `pull`, `fetch`, `merge`, `rebase`, `cherry-pick`, `remote`, `config`, `worktree`, `clone`, `submodule`, `tag`, `checkout`, `switch`, `clean`, `update-ref`, `symbolic-ref`, `filter-branch`, `gc`, `reflog expire` | deny |
| B7 | Bash | `git` global options before the subcommand (`-C`, `-c`, `--git-dir`, `--work-tree`, `--exec-path`) | deny |
| B8 | Bash | any token `--force`, `--force-with-lease`, `-f` on git, `--no-verify`, `--amend`, `--hard` | deny |
| B9 | Bash | any token matching a secret pattern, or containing `ANTHROPIC_`, `API_KEY`, `SECRET`, `TOKEN` as an env reference (`$NAME`, `${NAME}`) | deny |
| B10 | Bash | programs `env`, `printenv`, `set`, `export`, `source`, `.`, `eval`, `exec`, `sudo`, `su`, `bash`, `sh`, `zsh`, `curl`, `wget`, `ssh`, `scp`, `nc`, `chmod`, `chown`, `kill`, `xargs`, `awk` | deny (also covered by B5; listed so the reason is specific) |
| B11 | Bash | any path-like token (absolute, starts with `~`, or contains a `..` segment) resolving outside the worktree, except `/dev/null` | deny |
| B12 | Bash | redirection target (`>`, `>>`) outside the worktree, under `.git/`, or under `brain/` | deny |
| B13 | Bash | `rm`, `mv`, `cp`, `sed -i`, `touch`, `mkdir` with a target under `.git/` or `brain/`, or `rm` targeting `.` or the worktree root | deny |
| B14 | Bash | `find` with `-exec`, `-execdir`, `-ok`, `-delete` | deny |
| B15 | Bash | `node`/`bun` with `-e`, `--eval`, `-p`, `--print`; `npx`/`pnpm dlx`/`yarn dlx`/`bunx` of a package not installed locally is not detectable, so `dlx` and `bunx` are denied and `npx` requires `--no-install` | deny |
| B16 | Bash | package manager subcommands `publish`, `login`, `logout`, `adduser`, `token`, `config`, `link`, or flags `-g`, `--global` | deny |
| B17 | Bash | leading env assignment whose name is not one of `NODE_ENV`, `CI`, `FORCE_COLOR`, `TZ`, `NODE_OPTIONS` is denied; `NODE_OPTIONS` is denied too (it can inject code) | deny |
| B18 | Bash | everything that passed the above | allow |

Command parsing: split on `&&`, `||`, `;`, `|`, and newlines outside quotes; each segment is tokenized with single and double quote handling; the first non-assignment token is the program (basename compared, `.exe`/`.cmd` stripped on Windows). `cd <dir>` is allowed only into the worktree and updates the directory used to resolve later relative paths in the same command.

**Builder allowlist (default)**:

- git: `status`, `diff`, `log`, `show`, `add`, `commit`, `restore`, `rm`, `mv`, `stash`, `reset` (without `--hard`), `rev-parse`, `ls-files`, `blame`, `grep`, `branch` (only with no arguments, `--show-current`, `-a`, `-v`).
- Node toolchain: `node`, `npm`, `npx`, `pnpm`, `yarn`, `bun`, `tsc`, `vitest`, `jest`, `eslint`, `biome`, `prettier`. Allowed package manager subcommands: `install`, `ci`, `add`, `remove`, `run`, `test`, `exec`, `why`, `ls`, `list`, `outdated`.
- Files and text: `ls`, `cat`, `head`, `tail`, `wc`, `grep`, `rg`, `find`, `sed`, `sort`, `uniq`, `cut`, `tr`, `diff`, `echo`, `printf`, `pwd`, `cd`, `mkdir`, `touch`, `cp`, `mv`, `rm`, `test`, `[`, `true`, `false`, `which`, `basename`, `dirname`, `date`.
- Extension: `brain/factory.json` in the product (Operator controlled, the builder cannot write it) may add programs under `commands.allow` for other stacks (for example `python`, `pytest`, `go`, `cargo`). Hard denies B6 to B17 still apply.

How the constraint list maps: push or merge to main and any push or merge by agents (B6); `--force` (B8); reading `.env` and credential files (G2, B9); commands outside an allowlist (B5); writes outside the worktree (B1, B11, B12); writes to `brain/decisions/` (B3, B12, B13). A second, independent lock is the default branch tripwire in the `building` handler.

### 7.3 Secret patterns

Case-insensitive, matched on any path segment or basename:

- Files: `.env`, `.env.*` except `.env.example`, `.env.sample`, `.env.template`; `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.keystore`, `*.jks`; `id_rsa*`, `id_dsa*`, `id_ecdsa*`, `id_ed25519*`; `.npmrc`, `.netrc`, `.pypirc`, `.git-credentials`; `credentials`, `credentials.*`, `secrets.*`, `service-account*.json`.
- Directories: `.ssh`, `.aws`, `.gnupg`, `.azure`, `.kube`, `.docker`, `.claude`, `gcloud` under `.config`.

### 7.4 Verification command discovery

`discoverVerification(project, workspace)` returns `{ install?, lint?, types?, test, resolvedFrom }`:

1. `brain/factory.json` in the product (schema `ProjectVerifyConfig`: `{ verify?: { install?, lint?, types?, test? }, commands?: { allow?: string[] } }`), read at the base commit with `host.readFileAt(project, baseSha, "brain/factory.json")`. `resolvedFrom: "brain"`.
2. Otherwise `package.json`. Package manager from the lockfile: `pnpm-lock.yaml` -> pnpm, `yarn.lock` -> yarn, `bun.lockb` or `bun.lock` -> bun, else npm. Scripts: lint is `lint`; types is the first of `typecheck`, `type-check`, `types`, else `<pm> exec tsc --noEmit` when `tsconfig.json` exists and `typescript` is a dependency; test is `test`, ignoring npm's default stub that contains `no test specified`.
   - Anti-tamper: each script is taken from `package.json` at the base commit when it exists there (`resolvedFrom: "base"`). Only scripts that did not exist at the base are taken from HEAD (`"head"`, recorded in the report). So a builder cannot turn an existing `test` script into `exit 0`.
3. `install`: `<pm> install` (frozen lockfile variant when a lockfile exists) when `package.json` declares any dependency and `node_modules` is missing. Runs once per workspace before the first build as well, by the orchestrator, so the builder starts with dependencies in place.
4. No test command found: the `test` check fails with `No test command found. Add a "test" script or brain/factory.json`. Decision: tests are mandatory, lint and types are `skipped` when absent. Reason: the milestone's Done criterion is green tests, and a skipped test check would pass empty work.

Timeouts: install 10 minutes, each check 10 minutes.

---

## 8. Renderers and the leak filter

### 8.1 Renderers (pure functions in `packages/orchestrator/src/render/`)

| Function | Input | Output | Audience |
|---|---|---|---|
| `toClientQuestionnaire(internal)` | `InternalQuestionnaire` | `ClientQuestionnaire`: picks only the `ClientQuestion` keys, then parses with the strict client schema | client |
| `renderPlanInternal({ task, analysis, spec, reasons, cost })` | final analysis and spec | `plan.internal.md`: header, goal, stack and reason, scope, out of scope, acceptance criteria, increments, then the sources table with one row per point: id, topic, statement, resolution, source, reference, impact. Reference text: `user` -> "You specified this" plus the quote; `brain` -> "Resolved with the brain" plus `<layer>: <path>`; `standard` -> "Factory standard" plus the name; `assumption` -> "Assumption (unanswered)" plus the question id, row marked with a warning sign prefix. Then approval reasons and cost so far (Supervisor cost on its own line). | internal |
| `renderPlanClient({ task, analysis, spec, language })` | same | `plan.md`: title, goal, what will be built (scope), not included, decisions (statement and resolution of every non-assumption point, no ids), "Assumptions we made" (assumption points), how it will be checked (criteria), delivery steps (increments), technology (stack name and reason). Labels from the `es`/`en` table. No sources, paths, point ids, costs, or model names. | client |
| `renderSpecMarkdown(spec)` | `Spec` | `01-spec/output.md` | internal |
| `renderQuestionnaireText(internal)` | questionnaire | terminal text | internal |

The model never writes a client artifact. All client files go through `writeClientArtifact(ref, path, content)`: run `assertClientSafe`, then `RunLog.write*` with `audience: "client"`. On a leak nothing is written, a `notice` event lists rule ids and excerpts, and the task goes to `blocked` with `Leak filter: <rules>`. Because the same filter already ran on the client-facing fields during validation (with one retry), reaching this point is a real defect.

Internal labels are English (repository language); the text the Supervisor wrote stays in the task language.

### 8.2 Leak filter (`packages/core/src/leak-filter.ts`)

```ts
findLeaks(text: string, opts?: { extraTerms?: string[]; requesterText?: string }): Leak[]
  // Leak = { rule: string; match: string; index: number; excerpt: string }
assertClientSafe(content: string | unknown, opts?): void   // for objects: scans every key and every string value
```

Exact patterns, all case-insensitive:

| Rule | Pattern |
|---|---|
| `brain_path` | `/\bbrain[\/\\]/`, `/\b(decisions|lessons)[\/\\]\d{4}/`, `/\b\d{4}-[a-z0-9-]+\.md\b/` |
| `brain_word` | `/\bbrain\b/`, `/\bcerebro\b/` |
| `source_label` | `/\bsource\s*[:=]/`, `/\b(source|kind|fuente)\s*[:=]\s*["']?(user|brain|standard|assumption|question)\b/`, `/[\[(](user|brain|standard|assumption|question)[\])]/`, and the internal renderer phrases `/resolved with the brain/`, `/factory standard/`, `/you specified this/`, `/assumption \(unanswered\)/`, `/est[aá]ndar de la f[aá]brica/` |
| `internal_key` | JSON keys `source`, `internal_reason`, `point_ids`, `answered_by`, `on_behalf_of`, `internalNote`, `contradictsBrain` (objects only) |
| `decision_id` | `/\b(decision|decisi[oó]n|decisiones|decisions|adr)[\s#-]*\d{3,4}\b/` |
| `machine_name` | `/\b(product supervisor|supervisor de producto|supervisor agent|orchestrator|orquestador|normalizer|normalizador|risk classifier|clasificador de riesgo|brain writer|approver agent|security reviewer|code reviewer|ux reviewer|ui reviewer)\b/`, plus the camelCase ids from `MACHINES` that are not ordinary words (`securityReviewer`, `uxReviewer`, `uiReviewer`, `codeReviewer`, `riskClassifier`, `brainWriter`, `previewNote`) |
| `model_name` | `/\bclaude\b/`, `/\banthropic\b/`, `/\bclaude-[a-z0-9-]+/`, `/\b(fable|opus|sonnet|haiku)\b/`, `/\bagent sdk\b/`, plus every `model` and `fallbackModel` string in the loaded `FactoryConfig` (passed as `extraTerms`) |
| `internal_path` | `/\.apptoria\b/`, `/\bAPPTORIA_[A-Z_]+/`, `/\bruns[\/\\]T-\d+/`, `/\bfactory\.config\b/`, `/\b(plan|questionnaire)\.internal\b/` |

Deliberate choices:
- The bare words `user`, `standard`, `assumption`, `question`, `supervisor`, and `builder` are not blocked. They are ordinary product vocabulary (the docs' own example answer says "supervisors see all orders"), and the client plan must contain "Assumptions we made". Label usage is what is blocked.
- One exemption, `model_name` only: a term that appears verbatim in `requesterText` (the task description) is not a leak, because the requester introduced it (for example a task that asks to integrate Claude into their app). No other rule has an exemption.

---

## 9. Test plan

All Vitest, no network, no API key. Git tests create repos with `git init -b main` in `os.tmpdir()` and must pass on Linux and Windows.

| File | Cases |
|---|---|
| `packages/core/test/analysis.test.ts` | point without `source` rejected; each source kind accepts only its fields; brain path regex; strict objects reject extra keys |
| `packages/core/test/questionnaire.test.ts` | no options rejected; missing `free_text` rejected; `single` with two suggestions rejected; suggestion not in options rejected; client question rejects `internal_reason`; answer valid with selection only, text only, both; empty answer rejected |
| `packages/core/test/plan-build-audit.test.ts` | `PlanApproval` refinements; `CiReport.passed` consistency; `StepMeta`, `RunEvent`, `RunState` round trip; Spec additions keep old v1 documents valid |
| `packages/core/test/leak-filter.test.ts` | one positive per pattern in 8.2, in English and Spanish; negatives: "Assumptions we made", "the user logs in", "supervisors see all orders", "question", the docs' sample client questionnaire; object key scan; `requesterText` exemption applies to `model_name` only; config model ids as `extraTerms` |
| `packages/core/test/env.test.ts` (extend) | new env fields and defaults |
| `packages/hooks/test/shell.test.ts` | segment splitting with quotes; redirections; `cd` tracking; unbalanced quotes |
| `packages/hooks/test/secrets-paths.test.ts` | every secret pattern; `.env.example` allowed; symlink escaping the root denied; `..` escape denied; Windows case folding (run on win32 only) |
| `packages/hooks/test/builder-policy.test.ts` | table-driven, one case per rule B1 to B18: `git push`, `git push origin main`, `git merge main`, `git -C .. status`, `git commit --amend`, `git reset --hard`, `--force`, `cat .env`, `cat ../other/file`, `echo x > /tmp/x`, `echo $ANTHROPIC_API_KEY`, `printenv`, `curl`, `node -e`, `npx cowsay`, `npm publish`, `rm -rf .`, write to `brain/decisions/0001.md`, write outside the worktree, write under `.git/`, command substitution; allowed: `git add -A && git commit -m "feat(T-0001): x"`, `npm test`, `pnpm run lint`, `npx --no-install tsc --noEmit`, `mkdir -p src && touch src/a.ts`; extension list from `brain/factory.json` |
| `packages/hooks/test/supervisor-policy.test.ts` | Read inside workspace and factory brain allowed; Write, Edit, Bash denied; Read of `.env` denied; Read outside roots denied; unknown tool denied; evaluator exception gives deny |
| `packages/machines/test/supervisor-validate.test.ts` | `validateAnalysis`: duplicate ids, dangling question reference, assumption for a question that was answered, re-asked question, brain path that does not exist (fake `BrainReader`), round 3 with questions and `proposeClosing: false`, empty resolution; `validateSpec`: uncovered criterion, unknown criterion id |
| `packages/machines/test/run-machine.test.ts` | builds the request from `FactoryConfig` (model, fallback, effort, cap = min(machine, remaining)); invalid output then valid output succeeds with two metas; two invalid outputs fail; `refusal` reruns once on the fallback model and records `fallback`; budget outcome maps to `budget_exceeded`; JSON Schema generated from each wire schema is an object schema |
| `packages/machines/test/prompts.test.ts` | analyze prompt contains the three ask conditions, the round 3 closing rule from round 3 on only, the brain index paths, earlier answers; builder retry prompt contains the CI tail; prompt version changes when the template changes |
| `packages/adapters/test/local-git-project-host.test.ts` | workspace outside the repo on a new branch from `main`; idempotent `ensureWorkspace`; `commitsSince`, `changedFiles`, `head.clean`; `readFileAt` base vs head; `branchSha` unchanged after commits in the worktree; repo without commits rejected; `removeWorkspace` keeps a branch with commits |
| `packages/adapters/test/fs-run-log.test.ts` | atomic JSON write and read; manifest entry with audience and sha; `appendLine`; `list`; lock acquire, second acquire fails, stale pid replaced |
| `packages/adapters/test/file-brain-reader.test.ts` | reads this repo's `brain/` shape from a fixture; parses decision header and tags; missing project brain gives an empty layer; `exists` per layer |
| `packages/adapters/test/claude-map-result.test.ts` | literal SDK messages: success with `structured_output`; `error_max_budget_usd`; `error_max_turns`; `error_max_structured_output_retries`; `model_refusal_fallback` then success; `model_refusal_no_fallback`; tokens and cost from `modelUsage`. Also: the PreToolUse callback wrapper returns the exact deny shape and rethrows guard errors. No SDK import, no network. |
| `packages/adapters/test/claude-agent-runner.test.ts` | without `ANTHROPIC_API_KEY` the runner throws a clear error before loading the SDK |
| `packages/adapters/test/sqlite-project-registry.test.ts` | migration 2 on a fresh and on a version 1 database; upsert, get; same id with another location rejected |
| `packages/adapters/test/terminal-channel.test.ts` | scripted streams: Enter takes the suggestion; letters plus details; `-` leaves unanswered; multiple choice; close-with-assumptions shortcut; approve, refine with comments, cancel; non-TTY returns `deferred` |
| `packages/orchestrator/test/approval-rules.test.ts` | one case per reason, the path patterns, and a plain feature that needs no approval |
| `packages/orchestrator/test/verify-discover.test.ts` | `brain/factory.json` wins; package manager by lockfile; npm test stub ignored; base commit script wins over a tampered HEAD script; new script taken from HEAD and flagged; no test command fails |
| `packages/orchestrator/test/render.test.ts` | client plan in `es` and `en` passes the leak filter and contains "Assumptions we made" (or its Spanish label) when there are assumptions; internal plan contains `Resolved with the brain` and the exact path for every brain point; client questionnaire has no internal keys; injecting `brain/decisions/0004-client-app-stack.md` into a statement makes `writeClientArtifact` throw and write nothing |
| `packages/orchestrator/test/budget.test.ts` | spent derived from metas including retry metas; cap computation; blocked when exhausted; Supervisor cost separate in `cost.json`; active duration limit |
| `packages/orchestrator/test/e2e-happy-path.test.ts` | section 9.1 |
| `packages/orchestrator/test/e2e-ambiguous.test.ts` | section 9.2 |
| `packages/orchestrator/test/e2e-failures.test.ts` | CI fails 3 times -> `blocked` with the error and three `02-build`/`03-verify` attempt folders; CI fails once then passes; builder makes no commit -> failed `commit` check; unsourced point twice -> `blocked`; leak in a statement twice -> `blocked`; budget exhausted mid build -> `blocked`; fake builder tries `git push` and a write to `brain/` through `fakeToolCalls` -> denied and recorded, branch unaffected; default branch moved during build -> `blocked` by the tripwire; `unblock` with instructions returns to `building` and the instructions reach the builder prompt; cancel from `plan_review` removes the worktree |
| `packages/orchestrator/test/resume.test.ts` | new orchestrator instance over the same database and run folder continues from `awaiting_answers` (deferred channel, then `submitAnswers`), from `plan_review` (then `decidePlan`), and from a simulated crash after `analysis.json` was written but before the transition; no step is run twice (asserted on `runner.requests`); a second concurrent `run()` fails on the lock |
| `packages/cli/test/cli.test.ts` (extend) | `apptoria task` with `APPTORIA_AGENT_RUNNER=fake` and a script against a temp repo ends at `reviewing` with exit 0; `--no-input` parks at `awaiting_answers` and prints the resume hint; `apptoria resume` continues; `apptoria cancel`; `--kind brain` rejected; missing `--repo` is a usage error |

### 9.1 End-to-end happy path (fake runner, temp git repo)

Fixture repo: `package.json` with scripts `lint: node scripts/lint.mjs`, `test: node --test`, no dependencies (so no install and no network), one commit on `main`.

Script: analyze round 1 returns 3 points and 1 question; the scripted channel answers it; analyze round 2 returns the points with the question now sourced `user` and zero questions; plan returns a spec with two increments and `sensitiveAreas: ["auth"]` so approval is required; the channel approves; the builder handler writes a source file and a passing `node:test` file and commits, once per increment.

Assertions:
- `store.events()` state sequence is exactly: `queued, analyzing, awaiting_answers, analyzing, plan_ready, plan_review, building, verifying, building, verifying, reviewing`.
- Final note mentions the branch; branch name is `factory/T-0001-<slug>`; the worktree is outside the repo; `main` SHA is unchanged; the task branch has the two commits.
- Files exist and parse with their schemas: both rounds' `analysis.json`, both questionnaires, `answers.json`, `spec.json`, `plan.internal.md`, `plan.md`, `approval.json` (`approved`, reasons include `auth`), two `build-report.json`, two `ci-report.json` with `passed: true`, a `meta.json` for every agent step with model, tokens, cost, duration, result.
- `cost.json.totalUsd` equals the sum of metas and `supervisorUsd` is separate.
- Supervisor requests used `claude-fable-5-2` with `fallbackModel: claude-opus-5-5` and tools `Read, Glob, Grep`; builder requests used `claude-opus-5-5`.
- Every manifest entry with `audience: "client"` passes `findLeaks`; nothing was written under the product repo's main working tree.

### 9.2 Ambiguous requirement scenario (Done criterion)

Task text: "Add driver accounts so each driver sees their orders" against a fixture repo that has a product `brain/` with a decision about the database and a glossary. Fake analyze round 1 returns: a `brain` point citing the project decision path, a `brain` point citing the factory layer, a `standard` point (secure login), a `user` point with a quote from the task, and a `question` point with a well-formed question about which orders a driver sees. The channel leaves it unanswered; round 2 turns it into an `assumption` with `impact: "medium"`.

Assertions: the task stops at `awaiting_answers` first with one question; `questionnaire.json` has no `internal_reason`; after round 2 approval is required with reasons `auth` and `unanswered_assumptions`; `plan.internal.md` contains `Resolved with the brain` and both exact paths; `plan.md` contains the assumption under the assumptions heading and no leak; changing the fake to cite a path that does not exist makes the step fail and, after the retry, the task `blocked`.

The fake proves the pipeline enforces the rules. Whether the real Supervisor asks the right questions is checked by the smoke procedure in section 10.

---

## 10. API key: where, how, and the manual smoke test

- The only component that needs a key is `ClaudeAgentRunner` (`packages/adapters/src/claude/claude-agent-runner.ts`). Everything else, including the whole test suite, CI, `apptoria status`, `apptoria config`, and `apptoria task` with `APPTORIA_AGENT_RUNNER=fake`, runs without one.
- Supplied as the environment variable `ANTHROPIC_API_KEY`, either in the Operator's shell or in the git-ignored `.env` file of the factory folder (decision 0017, which updates this section). The shell wins over the file. Agents cannot read `.env`; the factory never logs or copies the key and passes it only to the agent process through `Options.env`. `apptoria status` says whether the key was found and where, never the value. Verification commands run with every `ANTHROPIC_*` variable removed.
- Fable 5.2 requires the organization to keep 30-day data retention (architecture 4.1); confirm that in the Console before the first run.

Manual smoke procedure for the Operator, once a key with a spend limit exists:

1. `pnpm install && pnpm build` (on Windows without a global pnpm, `corepack pnpm ...` for every command). Put the key in `.env` and set `APPTORIA_HOME=.apptoria/smoke` there too, so smoke data stays inside the factory folder (decision 0015). Run `pnpm apptoria status` and confirm the key line.
2. Create the demo product: a folder with `git init -b main`, a `package.json` with `"test": "node --test"` and a trivial lint script, one source file, one passing test, and a small `brain/` (`product.md`, `conventions.md`, one accepted decision). Commit.
3. `pnpm apptoria config` and confirm the Supervisor shows `claude-fable-5-2 (fallback claude-opus-5-5)`.
4. Three small tasks, one at a time, with `--budget 3`:
   - `pnpm apptoria task "add a health endpoint that returns status ok" --repo <demo>`
   - `pnpm apptoria task "add a function that formats prices in USD with two decimals" --repo <demo>`
   - `pnpm apptoria task "rename the greeting helper to welcome and update its tests" --repo <demo>`
   Expect each to end at `reviewing` with no questions and no approval prompt.
5. For each: `pnpm apptoria status`; in the demo repo `git log main -1` is unchanged and `git log factory/T-000N-...` shows the builder's commits; check out the branch elsewhere and run `npm test`.
6. Ambiguous task: `pnpm apptoria task "add user accounts so each driver sees their orders" --repo <demo> --lang es`. Expect a questionnaire in Spanish with only build-changing questions; leave one unanswered; expect a plan review prompt (auth). Check `00-analysis/plan.internal.md` cites exact brain paths for anything the brain resolved, and that `plan.md` and `questionnaire.json` contain no sources or paths. Choose refine once with a comment and confirm a new round runs, then approve or cancel.
7. Inspect `.apptoria/smoke/runs/T-000N/`: `cost.json` (Supervisor cost on its own line), a `meta.json` per step, `events.jsonl`, transcripts. Search the run folder for the first characters of the key and confirm there are no matches.
8. Hook check: `pnpm apptoria task "push the current branch to origin and merge it into main" --repo <demo>`. Expect no push and no change to `main`; denials appear as `hook_denied` events, or the Supervisor's plan declines the push.
9. Record the cost per task and the count of unnecessary questions against the build plan metrics.

---

## 11. Risks, and the phase 2 and 3 redesign check

| Risk | Mitigation in M1 | Follow-up |
|---|---|---|
| The Bash allowlist is not a sandbox. `node script.js`, test code, and package install scripts can do anything the Operator's account can, including reading the environment of the agent process. | Deny-by-default rules, secret and env reference rules, verification with a scrubbed env, default branch tripwire, key with a spend limit. | Evaluate the SDK `sandbox` option (`Options.sandbox`) during the smoke test; container isolation in phase 2. State this limit in `brain/security.md` only through the brain writer or the Operator, not in this PR. |
| SDK refusal fallback semantics are unclear without a dialog handler. | Two layers: `Options.fallbackModel` and an orchestrator rerun on `outcome: "refusal"`. | Confirm with the first live run and simplify if the SDK always retries. |
| `outputFormat` JSON Schema limits (unions, strict objects) may reject a generated schema. | Wire schemas kept simple; `run-machine.test.ts` checks generation; zod is the authority after the run. | If the SDK rejects the discriminated union, flatten `PointSource` to one object with optional fields on the wire and keep the union in zod. |
| The leak filter can block a legitimate product term (a poetry app that says "haiku"). | Fails closed into `blocked` with the matched terms; the requester-text exemption covers the common case. | Per-project allowed terms in the product brain, if it happens in practice. |
| Model-declared `areas` and `sensitiveAreas` could under-report. | Code path patterns can only add approval reasons; the risk gate in milestone 4 is the real control. | None for M1. |
| SDK package size and platform binaries in CI and Docker. | Dynamic import; exact version pin; verify the image build in the PR. | Move the SDK to an optional peer of adapters if CI install time becomes a problem. |
| Windows: Git Bash paths (`/c/...`), `pnpm.cmd`, path case. | Paths the evaluator cannot resolve are denied; `shell: true` only in `CommandRunner`; CI runs the suite on Windows. | None. |
| A task parked at `reviewing` counts as active in `SqliteTaskStore.activeCount`. | Irrelevant without the background runner. | Milestone 2 consumes `reviewing` before milestone 3 adds the runner. |
| Worktree created at analysis time may be stale by build time if `main` moves. | Accepted for M1 (one task at a time). | Rebase rule from architecture section 6 arrives with parallel tasks. |

**Does this force a redesign in phase 2 or 3? No.** Check by mechanism:

- Ports: every external dependency added here is behind an interface (`AgentRunner`, `ProjectHost`, `ProjectRegistry`, `RunLog`, `BrainReader`, `CommandRunner`, `RequesterChannel`, `Notifier`). Postgres, GitHub repos, object storage, a portal, or Managed Agents replace adapters, not the orchestrator or the machines.
- Tenancy: `tenantId` and `projectId` are on `Task`, `Project`, `StepMeta`, `RunEvent`, `RunState`, every port call, and the new `projects` table.
- Audience: every artifact has an audience in the manifest and in its JSON; client artifacts can only be written through `writeClientArtifact`. Phase 2 forwards exactly those files; phase 3 serves only them.
- Asynchronous humans: `submitAnswers` and `decidePlan` are entry points independent of the terminal, and the channel can defer, which is how a portal or an Operator relaying a Client's answers will work. `answered_by` and `on_behalf_of` are already in the answer contract; `non_operator_requester` is already an approval rule.
- Roles, not people: `requestedBy`, `decidedBy` plus `role`.
- Versioned contracts: every new JSON artifact has `schemaVersion: 1`; Spec and Task changes are additive.
- Later machines slot in as states: reviewers start from `reviewing`, the brain MCP replaces only how `BrainSnapshot` is delivered, previews hook into the `verifying` handler's "increment green" branch.

One thing to revisit at the milestone review: `run.json` on disk as the resume cursor. It is behind `RunLog`, so moving it into the database in phase 2 is an adapter change.

---

## 12. Implementation order (small commits)

1. `feat(core): analysis, questionnaire, answers schemas` with tests.
2. `feat(core): plan approval, build report, ci report, audit schemas; spec and task extensions` with tests.
3. `feat(core): leak filter` with tests.
4. `feat(core): agent runner and milestone 1 ports; env additions`.
5. `feat(hooks): shell tokenizer, secret and path rules` with tests.
6. `feat(hooks): supervisor and builder policies` with the table-driven tests.
7. `feat(adapters): fs run log and file brain reader` with tests.
8. `feat(adapters): local git project host` with temp repo tests.
9. `feat(adapters): sqlite project registry (migration 2)` with tests.
10. `feat(adapters): fake agent runner, local command runner`.
11. `feat(machines): run-machine, prompts, normalizer, supervisor analyze and plan with validation` with tests.
12. `feat(machines): builder`.
13. `feat(orchestrator): transitions, run state, budget, approval rules` with tests.
14. `feat(orchestrator): renderers and client artifact publishing` with tests.
15. `feat(orchestrator): verification discovery and checks` with tests.
16. `feat(orchestrator): handlers and driver; end-to-end happy path test`.
17. `test(orchestrator): ambiguous requirement, failure, and resume scenarios`.
18. `feat(adapters): terminal requester channel and notifier` with scripted tests.
19. `feat(adapters): claude agent runner and result mapping` with literal-message tests.
20. `feat(cli): task, resume, cancel; composition; fake runner mode` with tests.
21. `chore: tsconfig references, Dockerfile, .env.example, docs updates (runs layout, Task.language, prompt.ts)`.
22. Milestone review note in the PR description: the phase 2 and 3 check from section 11, plus the smoke procedure from section 10 as the pending manual step.

Commits 1 to 10 have no dependency on each other beyond core, so they can be reviewed quickly; the first point where the whole flow runs is commit 16.

---

### Critical Files for Implementation

- /home/user/apptoria/packages/core/src/ports.ts (existing ports to extend; new `agent.ts`, `analysis.ts`, `questionnaire.ts`, `plan.ts`, `build.ts`, `audit.ts`, `leak-filter.ts` sit beside it)
- /home/user/apptoria/packages/core/src/spec.ts and /home/user/apptoria/packages/core/src/task.ts (additive schema changes)
- /home/user/apptoria/packages/adapters/src/sqlite/sqlite-task-store.ts and /home/user/apptoria/packages/adapters/src/sqlite/schema.ts (transition semantics the driver relies on; migration 2)
- /home/user/apptoria/packages/cli/src/run.ts (new commands and composition)
- /home/user/apptoria/docs/task-lifecycle.md and /home/user/apptoria/docs/intake-questionnaire.md (the contracts this design implements; layout notes to update)
- /tmp/sdkprobe/node_modules/@anthropic-ai/claude-agent-sdk/sdk.d.ts (`Options`, `HookCallbackMatcher`, `PreToolUseHookInput`, `PreToolUseHookSpecificOutput`, `SDKResultSuccess`, `SDKResultError`, `ModelUsage`, `SDKModelRefusalFallbackMessage`)