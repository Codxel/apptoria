import type {
  AgentRunner,
  AgentRunRequest,
  AgentRunResult,
  AnalysisPoint,
  BrainSnapshot,
  InternalQuestion,
  LearningInput,
  Spec,
  SupervisorAnalyzeOutput,
  Task,
  ToolGuard,
} from "@apptoria/core";

export const task: Task = {
  id: "T-0001",
  tenantId: "local",
  projectId: "shop",
  source: "manual",
  kind: "feature",
  title: "Order list for drivers",
  description: "Drivers need a list of their orders. Only show orders from today.",
  attachments: [],
  priority: "normal",
  requestedBy: "operator",
  budgetUsd: 10,
  previews: { mode: "off" },
  language: "en",
  createdAt: "2026-12-06T10:00:00.000Z",
};

export const allowAll: ToolGuard = () => ({ decision: "allow" });

export function point(overrides: Partial<AnalysisPoint> = {}): AnalysisPoint {
  return {
    id: "P1",
    topic: "screens",
    statement: "Drivers see a list of their orders.",
    resolution: "A list screen shows the orders of the signed-in driver.",
    source: { kind: "user", quote: "Drivers need a list of their orders" },
    impact: "medium",
    areas: ["ui"],
    areaEffect: "touches",
    ...overrides,
  };
}

export function question(overrides: Partial<InternalQuestion> = {}): InternalQuestion {
  return {
    id: "Q1",
    topic: "roles",
    question: "Which orders can each driver see?",
    why_it_matters: "Defines permissions and which screens each role sees.",
    type: "single",
    options: [
      { id: "a", text: "Only their own" },
      { id: "b", text: "All orders in their zone" },
    ],
    suggestion: ["a"],
    free_text: { label: "Other answer or details" },
    if_unanswered: "We will assume 'Only their own'.",
    internal_reason: "Nothing in the request or the stored knowledge defines visibility.",
    point_ids: ["P2"],
    impact: "high",
    ...overrides,
  };
}

export function analysis(
  overrides: Partial<SupervisorAnalyzeOutput> = {},
): SupervisorAnalyzeOutput {
  return {
    summary: "A list of orders for drivers.",
    points: [point()],
    questions: [],
    proposeClosing: false,
    ...overrides,
  };
}

/** Analysis with one question point P2 linked to Q1. */
export function analysisWithQuestion(): SupervisorAnalyzeOutput {
  return analysis({
    points: [
      point(),
      point({
        id: "P2",
        topic: "roles",
        statement: "Which orders each driver can see.",
        resolution: "",
        source: { kind: "question", questionId: "Q1" },
        impact: "high",
        areas: ["auth"],
      }),
    ],
    questions: [question()],
  });
}

export const brain: BrainSnapshot = {
  core: [
    {
      layer: "factory",
      path: "brain/security.md",
      text: "# Security\n\n- No agent pushes to main.",
    },
    {
      layer: "factory",
      path: "brain/conventions.md",
      text: "# Conventions\n\n- Strict TypeScript.",
    },
  ],
  decisions: [
    {
      layer: "factory",
      path: "brain/decisions/0004-client-app-stack.md",
      id: "0004",
      title: "Default stack for web apps",
      status: "proposed",
      tags: ["stack", "clients"],
      decision: "Default for web apps: Next.js + TypeScript\n+ Postgres + Tailwind.",
    },
  ],
  others: [{ layer: "project", path: "brain/product.md" }],
  lessons: [],
};

export const spec: Spec = {
  schemaVersion: 1,
  taskId: "T-0001",
  goal: "Drivers see their orders for today.",
  stack: { name: "Next.js", reason: "The existing codebase uses it." },
  scope: ["Order list screen"],
  outOfScope: ["Editing orders"],
  acceptanceCriteria: [
    { id: "AC1", text: "The list shows only today's orders.", checkedBy: "test", pointIds: ["P1"] },
    { id: "AC2", text: "A driver sees only their own orders.", checkedBy: "test", pointIds: [] },
  ],
  increments: [
    { id: "I1", title: "Order list", criteria: ["AC1"], usable: true, description: "List screen." },
    { id: "I2", title: "Visibility", criteria: ["AC2"], usable: true },
  ],
  affectedFiles: ["src/orders.ts"],
  captures: [],
  sensitiveAreas: [],
  contradictsBrain: [],
};

/** A learning input of a merged task (milestone 5 design 6.2): one answer, one review round, one failure. */
export const learningInput: LearningInput = {
  schemaVersion: 1,
  taskId: "T-0001",
  task: {
    id: "T-0001",
    kind: "feature",
    title: "Order list for drivers",
    description: "Drivers need a list of their orders. Only show orders from today.",
    language: "en",
  },
  questions: [
    {
      ref: "R1/Q1",
      text: "Which orders can each driver see?",
      selected: ["Only their own"],
      answeredBy: "operator",
    },
    {
      ref: "R1/Q2",
      text: "How long are orders kept?",
      selected: [],
      assumption: "We will assume 30 days.",
    },
  ],
  spec: {
    goal: "Drivers see their orders for today.",
    stack: "Next.js",
    scope: ["Order list screen"],
    outOfScope: ["Editing orders"],
    acceptanceCriteria: [
      { ref: "AC1", text: "The list shows only today's orders." },
      { ref: "AC2", text: "A driver sees only their own orders." },
    ],
    sensitiveAreas: [],
    contradictions: [],
  },
  reviews: [
    {
      round: 1,
      decision: "changes_requested",
      decidedBy: "approver",
      changes: [
        {
          ref: "R1/security/SEC-1",
          reviewer: "security",
          title: "Orders of other drivers are readable",
          instruction: "Filter the query by the signed-in driver.",
        },
      ],
      waived: [],
    },
    { round: 2, decision: "approve", decidedBy: "rule", changes: [], waived: [] },
  ],
  operatorComments: [{ ref: "approve", text: "Keep the list sorted by time." }],
  failures: [
    {
      id: "T-0001#1",
      kind: "tool_denied",
      machine: "builder",
      tool: "Bash",
      ruleId: "B15",
      count: 2,
      summary: "Bash refused by B15 (2x): npx downloads and runs packages",
      signature: "4f9c21ab00000000",
    },
  ],
  change: {
    files: [{ path: "src/orders.ts", status: "modified", additions: 12, deletions: 1 }],
    patch: "diff --git a/src/orders.ts b/src/orders.ts\n+export const x = 1;\n",
    patchTruncated: false,
  },
  related: [
    {
      path: "brain/decisions/0004-client-app-stack.md",
      layer: "factory",
      title: "Default stack for web apps",
      status: "proposed",
    },
  ],
};

/** Minimal scripted runner: returns the queued results in order and records requests. */
export class ScriptedRunner implements AgentRunner {
  readonly requests: AgentRunRequest[] = [];
  constructor(private readonly results: Partial<AgentRunResult>[]) {}
  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    this.requests.push(request);
    const next = this.results.shift();
    if (!next) throw new Error("ScriptedRunner: no result left");
    return {
      outcome: "success",
      costUsd: 0.1,
      tokens: { input: 100, output: 50, cacheRead: 10, cacheCreation: 5 },
      requestedModel: request.model,
      modelsUsed: [request.model],
      durationMs: 1234,
      numTurns: 2,
      deniedToolCalls: [],
      errors: [],
      ...next,
    };
  }
}
