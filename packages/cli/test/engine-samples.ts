import type { WireSchemaKey } from "@apptoria/machines";

/**
 * One valid structured answer per `WIRE_SCHEMAS` key, for the engine tests: the mock Messages
 * API returns it through StructuredOutput and the test parses it with the zod schema. A key
 * without a sample is a type error here and a failing test.
 */
export const ENGINE_SAMPLES: Readonly<Record<WireSchemaKey, unknown>> = {
  normalizer: {
    title: "Add a health check",
    kind: "feature",
    description: "Add an endpoint that returns status ok.",
    language: "en",
  },
  supervisorAnalyze: {
    summary: "A health endpoint that reports the service is up.",
    points: [
      {
        id: "P1",
        topic: "integrations",
        statement: "The service exposes a health endpoint.",
        resolution: "GET /health returns status ok.",
        source: { kind: "user", quote: "add a health endpoint" },
        impact: "low",
        areas: ["api"],
        areaEffect: "touches",
      },
    ],
    questions: [],
    proposeClosing: false,
  },
  supervisorPlan: {
    goal: "The service reports that it is up.",
    stack: { name: "Node.js", reason: "The existing codebase uses it." },
    scope: ["Health endpoint"],
    outOfScope: ["Monitoring dashboards"],
    acceptanceCriteria: [
      { id: "AC1", text: "GET /health returns status ok.", checkedBy: "test", pointIds: ["P1"] },
    ],
    increments: [{ id: "I1", title: "Health endpoint", criteria: ["AC1"], usable: true }],
    affectedFiles: ["src/server.js"],
    captures: [{ route: "/health", viewport: "desktop", note: "The status text" }],
    sensitiveAreas: [],
    contradictsBrain: [],
    language: "en",
  },
  supervisorRefresh: {
    affectedFiles: ["src/health.ts", "test/health.test.ts"],
    captures: [],
    increments: [{ id: "I1", description: "Add the health route next to the new router." }],
    criterionRoutes: [],
    reason: "The router moved to src/router.ts; the health route now goes beside it.",
  },
  supervisorLight: {
    analysis: {
      summary: "A health endpoint that reports the service is up.",
      points: [
        {
          id: "P1",
          topic: "integrations",
          statement: "The service exposes a health endpoint.",
          resolution: "GET /health returns status ok.",
          source: { kind: "user", quote: "add a health endpoint" },
          impact: "low",
          areas: ["api"],
          areaEffect: "touches",
        },
      ],
      questions: [],
      proposeClosing: false,
    },
    plan: {
      goal: "The service reports that it is up.",
      stack: { name: "Node.js", reason: "The existing codebase uses it." },
      scope: ["Health endpoint"],
      outOfScope: [],
      acceptanceCriteria: [
        { id: "AC1", text: "GET /health returns status ok.", checkedBy: "test", pointIds: ["P1"] },
      ],
      increments: [{ id: "I1", title: "Health endpoint", criteria: ["AC1"], usable: true }],
      affectedFiles: ["src/server.js"],
      captures: [],
      sensitiveAreas: [],
      contradictsBrain: [],
      language: "en",
    },
  },
  supervisorReduce: {
    reason: "The Operator leaves the uptime out; the health endpoint stays as built.",
    increments: [{ id: "I1", title: "Health endpoint", description: "", criteria: ["AC1"] }],
    acceptanceCriteria: [{ id: "AC1", text: "GET /health returns status ok." }],
    scope: ["Health endpoint"],
    outOfScope: ["Uptime"],
    affectedFiles: ["src/server.js"],
    captures: [],
  },
  supervisorAdjust: {
    needsFullReplan: false,
    reason: "The requester asked for the uptime too; one new increment adds it.",
    newIncrements: [
      {
        id: "I2",
        title: "Uptime",
        description: "Show the uptime with the status.",
        criteria: ["AC2"],
      },
    ],
    newCriteria: [
      {
        id: "AC2",
        text: "GET /health returns the uptime.",
        checkedBy: "test",
        pointIds: [],
        route: "",
      },
    ],
    editedIncrements: [],
    affectedFiles: ["src/server.js"],
    captures: [],
  },
  supervisorScope: {
    rulings: [
      {
        findingId: "CODE-2",
        ruling: "out_of_scope",
        reason: "Caching is new work.",
        backlog: { title: "Cache health results", description: "Cache the health response." },
      },
    ],
  },
  builder: {
    status: "completed",
    summary: "Added the health endpoint with a test.",
    testsAdded: ["test/health.test.js"],
    criteriaCovered: [{ criterionId: "AC1", tests: ["test/health.test.js"] }],
    scopeQuestions: [],
    findingsAddressed: [{ findingId: "SEC-1", how: "Parameterized the query." }],
  },
  reviewer: {
    summary: "One injection risk.",
    findings: [
      {
        id: "SEC-1",
        severity: "critical",
        title: "SQL built by string concatenation",
        detail: "The name is concatenated into the query.",
        file: "src/users.js",
        line: 4,
        suggestedFix: "Use a parameterized query.",
        category: "injection",
        scopeChange: false,
      },
    ],
  },
  approver: {
    decision: "changes_requested",
    changes: [{ findingId: "SEC-1", instruction: "Parameterize the query in src/users.js:4." }],
    waived: [],
    reasoning: "A critical finding is open.",
  },
  riskClassifier: { level: "medium", reasons: ["Touches a database query."] },
  answerInterpretation: {
    answers: [{ id: "Q1", option_ids: ["b"], instruction: "only the status, never the version" }],
  },
  previewNote: {
    summary: "The health page now answers.",
    steps: [
      {
        title: "Open the health page",
        action: "Open the health page from the menu.",
        expected: "It says the app is running.",
        criteria: ["AC1"],
      },
    ],
    limitations: [],
  },
  brainWriter: {
    entries: [
      {
        kind: "decision",
        scope: "project",
        title: "Health checks answer without a database call",
        tags: ["health", "api"],
        context: "The request asked for a health endpoint.",
        statement: "The health endpoint returns status ok without reading the database.",
        consequences: "A database outage does not show in the health check.",
        appliesTo: ["all"],
        evidence: [{ kind: "request", ref: "task" }],
        supersedes: "",
      },
    ],
    covered: [{ subject: "Parameterized SQL", path: "brain/security.md" }],
    summary: "One decision about the health endpoint.",
  },
};
