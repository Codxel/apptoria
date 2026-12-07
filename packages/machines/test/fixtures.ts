import type {
  AgentRunner,
  AgentRunRequest,
  AgentRunResult,
  AnalysisPoint,
  BrainSnapshot,
  InternalQuestion,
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
  sensitiveAreas: [],
  contradictsBrain: [],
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
