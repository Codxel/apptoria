import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type AgentRunRequest,
  type AnalysisPoint,
  defineFactoryConfig,
  type FactoryConfig,
  type FailureStore,
  type Finding,
  type IntakeChannel,
  type InternalQuestion,
  type InternalQuestionnaire,
  loadRuntimeEnv,
  type Notifier,
  type PlanReply,
  type Project,
  type QuestionnaireReply,
  type RequesterChannel,
  type ReviewerKind,
  type RunLog,
  type RuntimeEnv,
  type ScreenshotCapturer,
  STEP_CLASSES,
  type StepClass,
  type SupervisorAnalyzeOutput,
  type SupervisorPlanOutput,
  type Task,
} from "@apptoria/core";
import {
  FakeAgentRunner,
  type FakeHandler,
  type FakeHandlers,
  FileBrainReader,
  FsLearnedBrain,
  FsProjectLocks,
  FsRunLog,
  FULL_REPLAN,
  LocalCommandRunner,
  LocalGitProjectHost,
  type LocalGitProjectHostOptions,
  SqliteBrainEntryIndex,
  SqliteCostLedger,
  SqliteFailureStore,
  SqliteFileClaimStore,
  SqliteIntakeLedger,
  SqlitePreviewStore,
  SqliteProjectRegistry,
  SqliteTaskStore,
} from "../../adapters/src/index.js";
import { createBrainToolServer } from "../../brain-mcp/src/index.js";
import { createOrchestrator, type Orchestrator } from "../src/index.js";

export const OPUS = "claude-opus-5-5";
export const FABLE = "claude-fable-5-2";
const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const claude = (model: string) => ({ provider: "anthropic", model });

export function testConfig(overrides: Partial<FactoryConfig["limits"]> = {}): FactoryConfig {
  return defineFactoryConfig({
    machines: {
      normalizer: { ...claude(HAIKU), effort: "low", maxBudgetUsd: 0.1, maxTurns: 3 },
      supervisor: { ...claude(FABLE), fallback: claude(OPUS), effort: "high", maxBudgetUsd: 3 },
      builder: { ...claude(OPUS), effort: "xhigh", maxBudgetUsd: 5 },
      previewNote: { ...claude(SONNET), maxBudgetUsd: 0.25 },
      securityReviewer: { ...claude(OPUS), maxBudgetUsd: 1 },
      uxReviewer: { ...claude(SONNET), maxBudgetUsd: 0.5 },
      uiReviewer: { ...claude(OPUS), maxBudgetUsd: 1 },
      codeReviewer: { ...claude(SONNET), maxBudgetUsd: 0.5 },
      approver: { ...claude(OPUS), maxBudgetUsd: 0.5 },
      riskClassifier: { ...claude(OPUS), maxBudgetUsd: 0.25 },
      brainWriter: { ...claude(SONNET), maxBudgetUsd: 0.5 },
    },
    limits: {
      taskBudgetUsd: 10,
      maxConcurrentTasks: 3,
      maxCiAttempts: 3,
      maxApprovalRounds: 3,
      maxTaskDurationMinutes: 300,
      answerReminderDays: 7,
      answerBlockDays: 14,
      ...overrides,
    },
    // Milestone 4 design 13: automatic merge is off in the harness, so milestone 1 to 3 tests keep
    // their shape (they end at human_review); tests of milestone 4 turn it on.
    risk: { autoMerge: false },
    // Milestone 5 design 15: brain changes wait in the harness, so earlier tests keep their end
    // state; tests of milestone 5 turn applying on.
    learning: { autoApply: false },
    // Milestone 8 items 15 and 18: the harness keeps the old minimum step budget and the full
    // analysis and plan, so earlier tests keep their shape; tests of milestone 8 turn them on.
    budget: { stepReserveUsd: LEGACY_RESERVES },
    supervisor: { lightPath: false },
  });
}

/** Every step class at the old minimum step budget (milestone 8 item 15 off). */
export const LEGACY_RESERVES = Object.fromEntries(STEP_CLASSES.map((c) => [c, 0.01])) as Record<
  StepClass,
  number
>;

/** `testConfig` with automatic merge on (milestone 4 tests). */
export function autoMergeConfig(overrides: Partial<FactoryConfig["limits"]> = {}): FactoryConfig {
  return { ...testConfig(overrides), risk: { autoMerge: true } };
}

/** A classifier reply. */
export function riskReply(level: "low" | "medium" | "high" = "low", reasons?: string[]) {
  return {
    structuredOutput: { level, reasons: reasons ?? [`The change is ${level} risk (src).`] },
  };
}

/** A brain writer reply (milestone 5 design 6.3). */
export function writerReply(
  entries: unknown[] = [],
  extra: { covered?: unknown[]; summary?: string; costUsd?: number } = {},
) {
  return {
    structuredOutput: {
      entries,
      covered: extra.covered ?? [],
      summary:
        extra.summary ?? (entries.length === 0 ? "Nothing new." : "Recorded what was settled."),
    },
    costUsd: extra.costUsd ?? 0,
  };
}

/** A "what to test" note reply (milestone 6 design 8.1): one step on the first criterion. */
export function noteReply(
  extra: { summary?: string; criteria?: string[]; limitations?: string[]; costUsd?: number } = {},
) {
  return {
    structuredOutput: {
      summary: extra.summary ?? "This increment adds a small part of the app.",
      steps: [
        {
          title: "Try the new part",
          action: "Open the app and use the new part.",
          expected: "It works as described.",
          criteria: extra.criteria ?? [],
        },
      ],
      limitations: extra.limitations ?? [],
    },
    costUsd: extra.costUsd ?? 0,
  };
}

/**
 * The harness defaults: a classifier that answers low, a brain writer that proposes nothing and
 * costs nothing, and a note with one step and no limitation, unless a test scripts its own.
 */
export function withDefaultClassifier(handlers: FakeHandlers): FakeHandlers {
  return {
    riskClassifier: () => riskReply("low"),
    brainWriter: () => writerReply(),
    previewNote: () => noteReply(),
    // Milestone 8 item 20: preview feedback goes to the full plan step unless a test scripts an
    // adjust of its own.
    "supervisor:adjust": () => ({ ...FULL_REPLAN, costUsd: 0 }),
    ...handlers,
  };
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

export function writeIn(root: string, rel: string, text: string): void {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

/** Best-effort removal of a temp folder (git object files can be read-only on Windows). */
export function removeTemp(dir: string): void {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  } catch {
    // A temp folder left behind is harmless.
  }
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export const PACKAGE_JSON = `${JSON.stringify(
  {
    name: "demo-product",
    private: true,
    type: "module",
    scripts: { lint: "node scripts/lint.mjs", test: "node --test" },
  },
  null,
  2,
)}\n`;

/** A product repo on `main` with one commit, node-only scripts, and no dependencies. */
export function makeProductRepo(base: string, files: Record<string, string> = {}): string {
  const repo = join(base, "product");
  mkdirSync(repo, { recursive: true });
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "commit.gpgsign", "false");
  const all: Record<string, string> = {
    "README.md": "# Demo product\n",
    "package.json": PACKAGE_JSON,
    "scripts/lint.mjs": 'console.log("lint ok");\n',
    ...files,
  };
  for (const [rel, text] of Object.entries(all)) writeIn(repo, rel, text);
  git(repo, "add", "-A");
  git(repo, "commit", "-m", "chore: init");
  return repo;
}

/** A small factory brain folder (the factory layer). */
export function makeFactoryBrain(base: string): string {
  const dir = join(base, "factory-brain");
  writeIn(dir, "conventions.md", "# Conventions\n\n- Strict TypeScript, tests first.\n");
  writeIn(dir, "security.md", "# Security\n\n- Passwords are hashed.\n");
  writeIn(
    dir,
    "decisions/0003-auth.md",
    "# 0003. Session based login\n\n- Status: accepted\n- Tags: auth\n\n## Decision\n\nUse server sessions.\n",
  );
  return dir;
}

type QuestionnaireStep = QuestionnaireReply | ((q: InternalQuestionnaire) => QuestionnaireReply);
type PlanStep = PlanReply;

/** A `RequesterChannel` that replays scripted replies and defers when the script runs out. */
export class ScriptedChannel implements RequesterChannel {
  readonly questionnaires: InternalQuestionnaire[] = [];
  readonly plans: { planInternalMd: string; reasons: string[] }[] = [];
  constructor(
    public questionnaireReplies: QuestionnaireStep[] = [],
    public planReplies: PlanStep[] = [],
  ) {}

  async askQuestionnaire(input: { task: Task; questionnaire: InternalQuestionnaire }) {
    this.questionnaires.push(input.questionnaire);
    const next = this.questionnaireReplies.shift();
    if (!next) return { kind: "deferred" as const };
    return typeof next === "function" ? next(input.questionnaire) : next;
  }

  async reviewPlan(input: {
    task: Task;
    planInternalMd: string;
    approval: { required: boolean; reasons: string[] };
  }) {
    this.plans.push({ planInternalMd: input.planInternalMd, reasons: input.approval.reasons });
    return this.planReplies.shift() ?? { kind: "deferred" as const };
  }
}

export class RecordingNotifier implements Notifier {
  readonly notices: { taskId: string; level: string; message: string }[] = [];
  async notify(n: { taskId: string; level: "info" | "warn" | "blocked"; message: string }) {
    this.notices.push(n);
  }
}

export type Harness = {
  base: string;
  home: string;
  repo: string;
  env: RuntimeEnv;
  config: FactoryConfig;
  store: SqliteTaskStore;
  projects: SqliteProjectRegistry;
  runLog: FsRunLog;
  host: LocalGitProjectHost;
  runner: FakeAgentRunner;
  channel: ScriptedChannel;
  notifier: RecordingNotifier;
  orchestrator: Orchestrator;
  project: Project;
  /** The spend ledger, when the harness was made with `ledger: true`. */
  ledger?: SqliteCostLedger;
  /** The failure store, when the harness was made with `failures` (milestone 5). */
  failures?: FailureStore;
  /** The brain entry index, when the harness was made with `brainIndex` (milestone 5). */
  brainIndex?: SqliteBrainEntryIndex;
  /** The preview store (milestone 6), wired unless the harness was made with `previews: false`. */
  previews?: SqlitePreviewStore;
  /** The file claim store (milestone 7), when the harness was made with `claims: true`. */
  claims?: SqliteFileClaimStore;
  /** A fresh orchestrator over the same database, run folder, and repo (a new process). */
  reopen(options?: {
    handlers?: FakeHandlers;
    channel?: ScriptedChannel;
    wrapRunLog?: (runLog: RunLog) => RunLog;
    screenshots?: ScreenshotCapturer;
  }): Harness;
  close(): Promise<void>;
  /** Closes the databases and removes the temp folder. */
  dispose(): Promise<void>;
};

export async function makeHarness(options: {
  handlers: FakeHandlers;
  channel?: ScriptedChannel;
  repoFiles?: Record<string, string>;
  config?: FactoryConfig;
  defaultCostUsd?: number;
  wrapRunLog?: (runLog: RunLog) => RunLog;
  screenshots?: ScreenshotCapturer;
  /** Wire the brain tool server (default true). */
  brainTools?: boolean;
  /** Wire the spend ledger and the queue (milestone 3 design 8). */
  ledger?: boolean;
  /** Wire a failure store: `true` for the SQLite one, or a given store (milestone 5). */
  failures?: boolean | FailureStore;
  /** Secret values masked in failure summaries. */
  secrets?: string[];
  /** Wire the SQLite brain entry index (milestone 5). */
  brainIndex?: boolean;
  /** How long a brain change waits for the product's brain lock. */
  brainLockWaitMs?: number;
  /** The orchestrator's clock. */
  now?: () => Date;
  /** Wire the learned brain folder `<home>/learned` (milestone 5 design 7.6; default true). */
  learned?: boolean;
  /** Wire the SQLite intake ledger and these channels (milestone 5 design 10). */
  intake?: { channels: IntakeChannel[] };
  /** Merge hook settings for the host (milestone 4 design 4.2). Default: none (disabled). */
  gateHook?: LocalGitProjectHostOptions["gateHook"];
  /** Wire the SQLite preview store (milestone 6; default true). */
  previews?: boolean;
  /** Whether a runner is live to serve previews (milestone 6 design 5.3). Default: not wired. */
  runnerLive?: () => Promise<boolean>;
  /** Wire the SQLite file claim store: file turns are on (milestone 7). Default false. */
  claims?: boolean;
  /** Extra environment variables for the runtime env (`APPTORIA_TURNS=off`). */
  envVars?: Record<string, string>;
}): Promise<Harness> {
  const base = tempDir("apptoria-orch-");
  const home = join(base, "home");
  mkdirSync(home, { recursive: true });
  const repo = makeProductRepo(base, options.repoFiles);
  const factoryBrainDir = makeFactoryBrain(base);
  const env = loadRuntimeEnv(
    { APPTORIA_HOME: home, APPTORIA_BRAIN_DIR: factoryBrainDir, ...options.envVars },
    home,
    base,
  );
  const config = options.config ?? testConfig();

  const build = (
    handlers: FakeHandlers,
    channel: ScriptedChannel,
    wrapRunLog?: (runLog: RunLog) => RunLog,
    screenshots?: ScreenshotCapturer,
  ): Harness => {
    const store = new SqliteTaskStore({ path: env.dbPath });
    const projects = new SqliteProjectRegistry({ path: env.dbPath });
    const runLog = new FsRunLog({ runsDir: env.runsDir });
    const host = new LocalGitProjectHost({
      worktreesDir: env.worktreesDir,
      ...(options.gateHook ? { gateHook: options.gateHook } : {}),
    });
    const runner = new FakeAgentRunner({
      handlers: withDefaultClassifier(handlers),
      ...(options.defaultCostUsd !== undefined ? { defaultCostUsd: options.defaultCostUsd } : {}),
    });
    const notifier = new RecordingNotifier();
    const ledger = options.ledger ? new SqliteCostLedger({ path: env.dbPath }) : undefined;
    const sqliteFailures =
      options.failures === true ? new SqliteFailureStore({ path: env.dbPath }) : undefined;
    const failures =
      sqliteFailures ?? (typeof options.failures === "object" ? options.failures : undefined);
    const brainIndex = options.brainIndex
      ? new SqliteBrainEntryIndex({ path: env.dbPath })
      : undefined;
    const intake = options.intake ? new SqliteIntakeLedger({ path: env.dbPath }) : undefined;
    const previews =
      options.previews !== false ? new SqlitePreviewStore({ path: env.dbPath }) : undefined;
    const claims = options.claims
      ? new SqliteFileClaimStore({ path: env.dbPath, ...(options.now ? { now: options.now } : {}) })
      : undefined;
    const orchestrator = createOrchestrator({
      store,
      projects,
      host,
      runLog: wrapRunLog ? wrapRunLog(runLog) : runLog,
      brain: new FileBrainReader(),
      agents: runner,
      commands: new LocalCommandRunner(),
      channel,
      notifier,
      config,
      env,
      locks: new FsProjectLocks({ dir: join(env.home, "locks") }),
      ...(intake
        ? {
            intakeLedger: intake,
            intakeCursors: intake,
            intakeChannels: options.intake?.channels ?? [],
          }
        : {}),
      ...(options.learned !== false
        ? { learned: new FsLearnedBrain(join(env.home, "learned")) }
        : {}),
      ...(options.brainTools !== false ? { brainTools: createBrainToolServer } : {}),
      ...(screenshots ? { screenshots } : {}),
      ...(ledger ? { ledger, queue: store } : {}),
      ...(failures ? { failures } : {}),
      ...(brainIndex ? { brainIndex } : {}),
      ...(options.brainLockWaitMs !== undefined
        ? { brainLockWaitMs: options.brainLockWaitMs }
        : {}),
      ...(options.secrets ? { secrets: options.secrets } : {}),
      ...(options.now ? { now: options.now } : {}),
      ...(previews ? { previews } : {}),
      ...(options.runnerLive ? { runnerLive: options.runnerLive } : {}),
      ...(claims ? { claims } : {}),
    });
    const project: Project = {
      tenantId: env.tenantId,
      projectId: "demo",
      location: repo,
      createdAt: "",
    };
    const harness: Harness = {
      base,
      home,
      repo,
      env,
      config,
      store,
      projects,
      runLog,
      host,
      runner,
      channel,
      notifier,
      orchestrator,
      project,
      ...(ledger ? { ledger } : {}),
      ...(failures ? { failures } : {}),
      ...(brainIndex ? { brainIndex } : {}),
      ...(previews ? { previews } : {}),
      ...(claims ? { claims } : {}),
      reopen: (o = {}) =>
        build(
          o.handlers ?? handlers,
          o.channel ?? new ScriptedChannel(),
          o.wrapRunLog,
          o.screenshots ?? screenshots,
        ),
      close: async () => {
        await store.close();
        await projects.close();
        await ledger?.close();
        await sqliteFailures?.close();
        await brainIndex?.close();
        await intake?.close();
        await previews?.close();
        await claims?.close();
      },
      dispose: async () => {
        await harness.close();
        removeTemp(base);
      },
    };
    return harness;
  };
  const harness = build(
    options.handlers,
    options.channel ?? new ScriptedChannel(),
    options.wrapRunLog,
    options.screenshots,
  );
  harness.project = await harness.projects.upsert({
    tenantId: env.tenantId,
    projectId: "demo",
    location: repo,
  });
  return harness;
}

/** Creates the task and drives it. */
export async function startTask(h: Harness, text: string, extra: { budgetUsd?: number } = {}) {
  const created = await h.orchestrator.createTask({ text, project: h.project, ...extra });
  const record = await h.orchestrator.run(created.task.tenantId, created.task.id);
  return { id: created.task.id, record };
}

export async function stateSequence(h: Harness, taskId: string): Promise<string[]> {
  return (await h.store.events(h.env.tenantId, taskId)).map((e) => e.to);
}

export function ref(h: Harness, taskId: string) {
  return { tenantId: h.env.tenantId, taskId };
}

// Script building blocks.

export const normalized = (title = "Add a greeting helper", language: "es" | "en" = "en") => ({
  structuredOutput: { title, kind: "feature", description: title, language },
});

export function point(id: string, overrides: Partial<AnalysisPoint> = {}): AnalysisPoint {
  return {
    id,
    topic: "behavior",
    statement: `Statement ${id}`,
    resolution: `Resolution ${id}`,
    source: { kind: "standard", name: "server-side validation" },
    impact: "low",
    areas: ["other"],
    areaEffect: "touches",
    ...overrides,
  };
}

export function question(
  id: string,
  pointIds: string[],
  overrides: Partial<InternalQuestion> = {},
) {
  const q: InternalQuestion = {
    id,
    topic: "behavior",
    question: "Which greeting should be shown?",
    why_it_matters: "It changes what the user sees.",
    type: "single",
    options: [
      { id: "a", text: "Hello" },
      { id: "b", text: "Welcome" },
    ],
    suggestion: ["a"],
    free_text: { label: "Other answer or details" },
    if_unanswered: "We will use Hello.",
    internal_reason: "Nothing in the request or the project says which greeting to use.",
    point_ids: pointIds,
    impact: "medium",
    ...overrides,
  };
  return q;
}

export function analysis(
  points: AnalysisPoint[],
  questions: InternalQuestion[] = [],
  extra: Partial<SupervisorAnalyzeOutput> = {},
): SupervisorAnalyzeOutput {
  return { summary: "Add a small helper.", points, questions, proposeClosing: false, ...extra };
}

export function spec(
  increments = 1,
  extra: Partial<SupervisorPlanOutput> = {},
): SupervisorPlanOutput {
  const ids = Array.from({ length: increments }, (_, i) => i + 1);
  return {
    goal: "Provide a greeting helper.",
    stack: { name: "Node.js", reason: "The project already uses Node.js." },
    scope: ["A greeting helper with tests"],
    outOfScope: ["Translations"],
    acceptanceCriteria: ids.map((n) => ({
      id: `AC${n}`,
      text: `Criterion ${n} holds`,
      checkedBy: "test" as const,
      pointIds: ["P1"],
    })),
    increments: ids.map((n) => ({
      id: `I${n}`,
      title: `Increment ${n}`,
      criteria: [`AC${n}`],
      usable: true,
      description: `Build part ${n}`,
    })),
    affectedFiles: ["src/greet.mjs"],
    captures: [],
    sensitiveAreas: [],
    contradictsBrain: [],
    language: "en",
    ...extra,
  };
}

export const builderOutput = {
  status: "completed",
  summary: "Implemented the increment with tests.",
  testsAdded: ["test/greet.test.mjs"],
  criteriaCovered: [],
  scopeQuestions: [],
};

export function commitAll(req: AgentRunRequest, message: string): void {
  const env = { ...process.env, ...req.env };
  execFileSync("git", ["add", "-A"], { cwd: req.cwd, env });
  execFileSync("git", ["commit", "-m", message], { cwd: req.cwd, env });
}

/** A builder handler that writes files, commits them, and reports. */
export function buildStep(
  files: Record<string, string>,
  options: { commit?: string | false; output?: unknown; costUsd?: number } = {},
): FakeHandler {
  return async (req) => {
    for (const [rel, text] of Object.entries(files)) writeIn(req.cwd, rel, text);
    if (options.commit !== false) {
      commitAll(req, options.commit ?? `feat(${req.taskId}): build increment`);
    }
    return {
      structuredOutput: options.output ?? builderOutput,
      ...(options.costUsd !== undefined ? { costUsd: options.costUsd } : {}),
    };
  };
}

export const passingFiles = (n: number) => ({
  [`src/part${n}.mjs`]: `export const part${n} = () => ${n};\n`,
  [`test/part${n}.test.mjs`]: `import test from "node:test";\nimport assert from "node:assert";\nimport { part${n} } from "../src/part${n}.mjs";\ntest("part ${n}", () => assert.strictEqual(part${n}(), ${n}));\n`,
});

export const failingFiles = (n: number) => ({
  [`test/broken${n}.test.mjs`]: `import test from "node:test";\nimport assert from "node:assert";\ntest("broken ${n}", () => assert.strictEqual(1, 2));\n`,
});

export const fixFile = (n: number) => ({
  [`test/broken${n}.test.mjs`]: `import test from "node:test";\nimport assert from "node:assert";\ntest("fixed ${n}", () => assert.strictEqual(2, 2));\n`,
});

const PREFIX: Record<ReviewerKind, string> = { security: "SEC", ux: "UX", ui: "UI", code: "CODE" };

/** A finding of a reviewer kind, `SEC-1` and so on. */
export function finding(
  kind: ReviewerKind,
  n: number,
  severity: Finding["severity"],
  extra: Partial<Finding> = {},
): Finding {
  return {
    id: `${PREFIX[kind]}-${n}`,
    severity,
    title: `${kind} finding ${n}`,
    detail: `Detail of ${kind} finding ${n}.`,
    file: "src/part1.mjs",
    line: 1,
    scopeChange: false,
    ...extra,
  };
}

/** A reviewer reply with the given findings. */
export function reviewerReply(findings: Finding[] = [], summary = "Reviewed the change.") {
  return { structuredOutput: { summary, findings } };
}

/** Handlers for the four reviewers that find nothing. */
export function cleanReviewers(): FakeHandlers {
  return {
    securityReviewer: () => reviewerReply(),
    uxReviewer: () => reviewerReply(),
    uiReviewer: () => reviewerReply(),
    codeReviewer: () => reviewerReply(),
  };
}

/** Handlers for a plain one-increment run with no questions and no approval. */
export function simpleHandlers(builder: FakeHandler | FakeHandler[]): FakeHandlers {
  return {
    ...cleanReviewers(),
    normalizer: () => normalized(),
    "supervisor:analyze": () => ({
      structuredOutput: analysis([
        point("P1", { source: { kind: "user", quote: "greeting helper" } }),
      ]),
    }),
    "supervisor:plan": () => ({ structuredOutput: spec(1) }),
    builder,
  };
}

export async function readJson(h: Harness, taskId: string, path: string): Promise<unknown> {
  return h.runLog.readJson(ref(h, taskId), path);
}

/** The SQL helper of the planted flaw: a query built by string concatenation. */
export const PLANTED_FLAW_FILES = {
  "src/users.js": `export function findUserQuery(name) {\n  return "SELECT * FROM users WHERE name = '" + name + "'";\n}\n`,
  "test/users.test.mjs": `import test from "node:test";\nimport assert from "node:assert";\nimport { findUserQuery } from "../src/users.js";\ntest("finds a user by name", () => assert.ok(findUserQuery("ana").includes("ana")));\n`,
};

/** The fix of the planted flaw: a parameterized query and a regression test. */
export const FIXED_FLAW_FILES = {
  "src/users.js": `export function findUserQuery(name) {\n  return { text: "SELECT * FROM users WHERE name = $1", values: [name] };\n}\n`,
  "test/users.test.mjs": `import test from "node:test";\nimport assert from "node:assert";\nimport { findUserQuery } from "../src/users.js";\ntest("finds a user by name", () => assert.deepStrictEqual(findUserQuery("ana").values, ["ana"]));\ntest("keeps input out of the SQL text", () => assert.ok(!findUserQuery("x' OR '1'='1").text.includes("OR")));\n`,
};

/** Builder call 1 of the Done scenario: commits the planted flaw with a passing test. */
export function plantedFlawBuilder(output: unknown = builderOutput): FakeHandler {
  return buildStep(PLANTED_FLAW_FILES, { output });
}

/**
 * A fix-round builder. With files, commits them; without, rewrites `fix-log.txt` and commits it
 * each call, so every fix round has a commit.
 */
export function fixBuilder(files?: Record<string, string>): FakeHandler {
  return async (req, callIndex) => {
    const content = files ?? { "fix-log.txt": `fix ${callIndex + 1}\n` };
    return buildStep(content, {
      commit: `fix(${req.taskId}): address review findings`,
      output: {
        ...builderOutput,
        summary: "Fixed the review findings.",
        findingsAddressed: [{ findingId: "SEC-1", how: "Parameterized the query." }],
      },
    })(req, callIndex);
  };
}

/** An approver reply that requests the given changes. */
export function changesRequested(changes: { findingId: string; instruction: string }[]) {
  return {
    structuredOutput: {
      decision: "changes_requested",
      changes,
      waived: [],
      reasoning: "Blocking findings are open.",
    },
  };
}

/** The copy change of the milestone 4 Done criterion: text in one UI component, and a test. */
export const COPY_CHANGE_FILES = {
  "src/components/Welcome.tsx": "export function Welcome() {\n  return <h1>Welcome back</h1>;\n}\n",
  "test/welcome.test.mjs":
    'import test from "node:test";\nimport assert from "node:assert";\ntest("welcome", () => assert.ok(true));\n',
};

/** The schema change of the milestone 4 Done criterion: a migration, and a test. */
export const SCHEMA_CHANGE_FILES = {
  "migrations/0001_notes.sql": "CREATE TABLE notes (id INTEGER PRIMARY KEY, body TEXT);\n",
  "test/notes.test.mjs":
    'import test from "node:test";\nimport assert from "node:assert";\ntest("notes", () => assert.ok(true));\n',
};

/** Every task's `decisions.jsonl` lines (milestone 4 test O16). */
export async function allDecisionLines(h: Harness): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  for (const record of await h.store.list(h.env.tenantId)) {
    const text = (await h.runLog.readText(ref(h, record.task.id), "06-risk/decisions.jsonl")) ?? "";
    for (const line of text.split("\n")) {
      if (line.trim() !== "") lines.push(JSON.parse(line) as Record<string, unknown>);
    }
  }
  return lines;
}

/**
 * The invariant behind the mandatory metric (milestone 4 test O16): every automatic merge
 * recorded is low risk with a passing gate. Returns the number of automatic merges seen.
 */
export async function expectOnlyLowAutoMerges(h: Harness): Promise<number> {
  let count = 0;
  for (const line of await allDecisionLines(h)) {
    if (line.decision !== "auto_merged") continue;
    count += 1;
    const risk = line.risk as { final?: string; gate?: string; boundedMedium?: boolean } | null;
    // Milestone 8 item 13: a medium change merges on its own only through the bounded check.
    const allowed = risk?.final === "low" || (risk?.final === "medium" && risk.boundedMedium);
    if (!allowed || risk?.gate !== "success" || line.role !== "factory") {
      throw new Error(
        `An automatic merge that is not low or bounded medium: ${JSON.stringify(line)}`,
      );
    }
  }
  return count;
}
