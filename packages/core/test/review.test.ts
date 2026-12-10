import { describe, expect, it } from "vitest";
import { RunStateSchema, StepMetaSchema } from "../src/audit.js";
import { BuilderOutputSchema } from "../src/build.js";
import { OperatorDecisionSchema } from "../src/decision.js";
import { ProjectVerifyConfigSchema } from "../src/project.js";
import {
  blockingFindings,
  FINDING_PREFIX,
  FindingSchema,
  type Review,
  ReviewerOutputSchema,
  ReviewSchema,
  reviewPasses,
} from "../src/review.js";
import { ReviewBundleSchema, ScreenshotRecordSchema } from "../src/review-bundle.js";
import { BacklogNoteSchema, ScopeRulingOutputSchema, ScopeRulingSchema } from "../src/scope.js";
import { ApproverOutputSchema, VerdictSchema } from "../src/verdict.js";

const at = "2026-12-07T10:00:00.000Z";
const sec1 = {
  id: "SEC-1",
  severity: "critical",
  title: "SQL injection",
  detail: "Query built by string concatenation",
  file: "src/users.js",
  line: 12,
  scopeChange: false,
} as const;

const review = {
  schemaVersion: 1,
  taskId: "T-0001",
  reviewer: "security",
  round: 1,
  headSha: "abc",
  status: "completed",
  evidence: "diff",
  decidedBy: "model",
  summary: "One issue",
  findings: [sec1],
} as const;

describe("Finding and Review", () => {
  it("accepts a finding with every optional field", () => {
    const full = {
      ...sec1,
      suggestedFix: "Use a parameterized query",
      category: "injection",
      screenshot: "home-desktop.png",
    };
    expect(FindingSchema.parse(full)).toEqual(full);
  });

  it("requires scopeChange and a prefixed id", () => {
    const { scopeChange: _s, ...noScope } = sec1;
    expect(FindingSchema.safeParse(noScope).success).toBe(false);
    expect(FindingSchema.safeParse({ ...sec1, id: "F1" }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...sec1, id: "SEC-" }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...sec1, extra: 1 }).success).toBe(false);
    expect(FindingSchema.safeParse({ ...sec1, title: "x".repeat(201) }).success).toBe(false);
    for (const prefix of Object.values(FINDING_PREFIX)) {
      expect(FindingSchema.safeParse({ ...sec1, id: `${prefix}-3` }).success).toBe(true);
    }
  });

  it("accepts the reviewer wire output, empty findings included", () => {
    expect(ReviewerOutputSchema.parse({ summary: "Clean", findings: [] }).findings).toEqual([]);
    expect(ReviewerOutputSchema.safeParse({ summary: "", findings: [] }).success).toBe(false);
  });

  it("accepts a completed, a skipped, and a carried forward review", () => {
    expect(ReviewSchema.parse(review)).toEqual(review);
    expect(
      ReviewSchema.parse({
        ...review,
        reviewer: "ui",
        status: "skipped",
        statusReason: "no UI in this change",
        decidedBy: "rule",
        findings: [],
      }).status,
    ).toBe("skipped");
    expect(
      ReviewSchema.parse({ ...review, round: 2, status: "carried_forward", carriedFromRound: 1 })
        .carriedFromRound,
    ).toBe(1);
    expect(ReviewSchema.safeParse({ ...review, model: "claude-opus-5-5" }).success).toBe(false);
    expect(ReviewSchema.safeParse({ ...review, round: 0 }).success).toBe(false);
  });

  it("fails a review with an open high finding", () => {
    expect(reviewPasses(ReviewSchema.parse(review))).toBe(false);
    expect(
      reviewPasses(ReviewSchema.parse({ ...review, findings: [{ ...sec1, severity: "low" }] })),
    ).toBe(true);
  });

  it("blockingFindings keeps in-scope critical and high findings only", () => {
    const code: Review = ReviewSchema.parse({
      ...review,
      reviewer: "code",
      findings: [
        { ...sec1, id: "CODE-1", severity: "high", scopeChange: true },
        { ...sec1, id: "CODE-2", severity: "medium" },
      ],
    });
    const reviews = [ReviewSchema.parse(review), code];
    expect(blockingFindings(reviews).map((f) => f.id)).toEqual(["SEC-1", "CODE-1"]);
    const ruling = ScopeRulingSchema.parse({
      schemaVersion: 1,
      taskId: "T-0001",
      round: 1,
      rulings: [
        {
          findingId: "CODE-1",
          ruling: "out_of_scope",
          reason: "New work",
          decidedBy: "supervisor",
        },
        { findingId: "SEC-1", ruling: "in_scope", reason: "Rule", decidedBy: "rule" },
      ],
    });
    expect(blockingFindings(reviews, ruling).map((f) => f.id)).toEqual(["SEC-1"]);
  });
});

describe("Verdict", () => {
  const verdict = {
    schemaVersion: 1,
    taskId: "T-0001",
    round: 1,
    headSha: "abc",
    decision: "changes_requested",
    decidedBy: "approver",
    changes: [],
    reasoning: "",
  };

  it("requires changes when the approver requests changes", () => {
    expect(VerdictSchema.safeParse(verdict).success).toBe(false);
    const parsed = VerdictSchema.parse({
      ...verdict,
      changes: [{ findingId: "SEC-1", instruction: "Parameterize the query" }],
    });
    expect(parsed.waived).toEqual([]);
    expect(parsed.outOfScope).toEqual([]);
  });

  it("allows rounds above three (the limit is config)", () => {
    expect(
      VerdictSchema.safeParse({ ...verdict, round: 4, decision: "approve", decidedBy: "rule" })
        .success,
    ).toBe(true);
  });

  it("requires headSha and decidedBy", () => {
    const { headSha: _h, ...noHead } = verdict;
    expect(VerdictSchema.safeParse({ ...noHead, decision: "approve" }).success).toBe(false);
    expect(
      VerdictSchema.safeParse({ ...verdict, decision: "approve", decidedBy: "model" }).success,
    ).toBe(false);
  });

  it("accepts an Operator change request with no finding ids", () => {
    const parsed = VerdictSchema.parse({
      ...verdict,
      round: 2,
      decidedBy: "operator",
      changes: [{ instruction: "Return the uptime too." }],
    });
    expect(parsed.changes[0]?.findingId).toBeUndefined();
  });

  it("accepts the approver wire output and rejects unknown keys", () => {
    const out = {
      decision: "changes_requested",
      changes: [{ findingId: "SEC-1", instruction: "Parameterize the query in src/users.js:12" }],
      waived: [{ findingId: "UX-1", reason: "duplicate of SEC-1" }],
      reasoning: "One critical finding",
    };
    expect(ApproverOutputSchema.parse(out)).toEqual(out);
    expect(ApproverOutputSchema.safeParse({ ...out, outOfScope: [] }).success).toBe(false);
    expect(ApproverOutputSchema.safeParse({ ...out, reasoning: "" }).success).toBe(false);
    expect(
      ApproverOutputSchema.safeParse({ ...out, changes: [{ instruction: "x" }] }).success,
    ).toBe(false);
  });
});

describe("Scope ruling and backlog", () => {
  it("accepts the Supervisor wire output with an optional backlog note", () => {
    const out = {
      rulings: [
        { findingId: "CODE-1", ruling: "in_scope", reason: "AC2 requires it" },
        {
          findingId: "CODE-2",
          ruling: "out_of_scope",
          reason: "New work",
          backlog: { title: "Paginate users", description: "Add pagination to GET /users" },
        },
      ],
    };
    expect(ScopeRulingOutputSchema.parse(out)).toEqual(out);
    expect(
      ScopeRulingOutputSchema.safeParse({
        rulings: [{ findingId: "CODE-1", ruling: "maybe", reason: "x" }],
      }).success,
    ).toBe(false);
    expect(
      ScopeRulingOutputSchema.safeParse({
        rulings: [{ findingId: "CODE-1", ruling: "in_scope", reason: "" }],
      }).success,
    ).toBe(false);
  });

  it("requires decidedBy in the stored ruling", () => {
    const ruling = {
      schemaVersion: 1,
      taskId: "T-0001",
      round: 1,
      rulings: [{ findingId: "SEC-1", ruling: "in_scope", reason: "Security rule" }],
    };
    expect(ScopeRulingSchema.safeParse(ruling).success).toBe(false);
    expect(
      ScopeRulingSchema.safeParse({
        ...ruling,
        rulings: [{ ...ruling.rulings[0], decidedBy: "rule" }],
      }).success,
    ).toBe(true);
  });

  it("accepts a backlog line", () => {
    const note = {
      schemaVersion: 1,
      at,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "demo",
      round: 1,
      findingId: "CODE-2",
      reviewer: "code",
      severity: "medium",
      title: "Paginate users",
      description: "Add pagination to GET /users",
    };
    expect(BacklogNoteSchema.parse(note)).toEqual(note);
    expect(BacklogNoteSchema.safeParse({ ...note, at: "yesterday" }).success).toBe(false);
  });
});

describe("Review bundle and screenshot record", () => {
  const bundle = {
    schemaVersion: 1,
    taskId: "T-0001",
    round: 1,
    baseSha: "a",
    headSha: "b",
    branch: "apptoria/T-0001",
    files: [
      {
        path: "src/users.js",
        status: "added",
        additions: 20,
        deletions: 0,
        binary: false,
        inPrompt: "inline",
      },
      {
        path: "pnpm-lock.yaml",
        status: "modified",
        additions: 3,
        deletions: 1,
        binary: false,
        inPrompt: "withheld",
      },
    ],
    changedSinceLastReview: [],
    diffPath: "04-review/round-1/diff.patch",
    ci: [
      {
        unitId: "I1",
        attempt: 1,
        passed: true,
        checks: [{ name: "test", status: "passed", command: "npm test" }],
        testTail: "ok",
      },
    ],
    ui: { hasUi: false, reason: "no UI files changed", screenshots: "not_applicable" },
  };

  it("accepts a bundle and has no field for builder output", () => {
    expect(ReviewBundleSchema.parse(bundle)).toEqual(bundle);
    expect(ReviewBundleSchema.safeParse({ ...bundle, buildSummary: "done" }).success).toBe(false);
    expect(ReviewBundleSchema.safeParse({ ...bundle, transcriptPath: "x" }).success).toBe(false);
  });

  it("caps the test tail and rejects an unknown file status", () => {
    const ci = [{ ...bundle.ci[0], testTail: "x".repeat(2049) }];
    expect(ReviewBundleSchema.safeParse({ ...bundle, ci }).success).toBe(false);
    const files = [{ ...bundle.files[0], status: "copied" }];
    expect(ReviewBundleSchema.safeParse({ ...bundle, files }).success).toBe(false);
  });

  it("accepts captured and skipped screenshot records", () => {
    const captured = {
      schemaVersion: 1,
      status: "captured",
      shots: [
        {
          file: "home-desktop.png",
          page: "home",
          viewport: "desktop",
          url: "http://localhost:3000/",
          bytes: 1024,
          sha256: "f".repeat(64),
        },
      ],
      problems: [],
    };
    // Records written before milestone 8 parse, with empty `missed` and `notes`.
    expect(ScreenshotRecordSchema.parse(captured)).toEqual({ ...captured, missed: [], notes: [] });
    const planned = {
      ...captured,
      headSha: "a".repeat(40),
      targets: [{ name: "orders-42", path: "/orders/42", viewports: ["desktop"] }],
      missed: [
        {
          page: "orders",
          viewport: "mobile",
          url: "http://127.0.0.1:5000/orders",
          reason: "HTTP 404",
        },
      ],
      baseUrl: "http://127.0.0.1:5000",
      notes: ["the start command ignored PORT=5000; used http://localhost:3000"],
    };
    expect(ScreenshotRecordSchema.parse(planned)).toEqual(planned);
    const skipped = {
      schemaVersion: 1,
      status: "skipped",
      reason: "No browser",
      code: "no_browser",
      shots: [],
      problems: [],
      missed: [],
      notes: [],
    };
    expect(ScreenshotRecordSchema.parse(skipped)).toEqual(skipped);
    expect(ScreenshotRecordSchema.safeParse({ ...skipped, code: "other" }).success).toBe(false);
  });
});

describe("Additive fields", () => {
  it("accepts the review steps in meta.json", () => {
    const meta = {
      schemaVersion: 1,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "demo",
      machine: "securityReviewer",
      round: 1,
      attempt: 1,
      provider: "anthropic",
      model: "claude-opus-5-5",
      modelsUsed: ["claude-opus-5-5"],
      promptVersion: "abc",
      startedAt: at,
      finishedAt: at,
      durationMs: 1,
      tokens: { input: 1, output: 1, cacheRead: 0, cacheCreation: 0 },
      costUsd: 0.1,
      numTurns: 1,
      result: "success",
      deniedToolCalls: 0,
    };
    for (const step of ["review", "approve", "scope"]) {
      expect(StepMetaSchema.safeParse({ ...meta, step }).success).toBe(true);
    }
    expect(StepMetaSchema.safeParse({ ...meta, step: "merge" }).success).toBe(false);
  });

  it("accepts review and fix rounds in run.json, and M1 files without them", () => {
    const run = {
      schemaVersion: 1,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "demo",
      round: 1,
      roundStatus: "planned",
      planVersion: 1,
      incrementIndex: 1,
      attempt: 1,
    };
    expect(RunStateSchema.parse(run).reviewRound).toBeUndefined();
    expect(RunStateSchema.parse({ ...run, reviewRound: 2, fixRound: 1 }).fixRound).toBe(1);
    expect(RunStateSchema.safeParse({ ...run, reviewRound: 0 }).success).toBe(false);
    expect(
      RunStateSchema.safeParse({
        ...run,
        lastFailure: {
          step: "review",
          machine: "uiReviewer",
          cause: "tool_refused",
          fingerprint: "x",
          count: 1,
          costUsd: 0.2,
        },
      }).success,
    ).toBe(true);
  });

  it("accepts findingsAddressed in builder output", () => {
    const out = {
      status: "completed",
      summary: "Fixed",
      testsAdded: ["test/users.test.js"],
      criteriaCovered: [],
      scopeQuestions: [],
      findingsAddressed: [{ findingId: "SEC-1", how: "Parameterized the query" }],
    };
    expect(BuilderOutputSchema.parse(out)).toEqual(out);
    expect(
      BuilderOutputSchema.safeParse({
        ...out,
        findingsAddressed: [{ findingId: "SEC-1", how: "" }],
      }).success,
    ).toBe(false);
  });

  it("accepts a loopback ui block and rejects anything else", () => {
    const ui = {
      enabled: true,
      start: "npm run dev",
      url: "http://localhost:5173",
      pages: [{ name: "home", path: "/" }],
      readyTimeoutMs: 60_000,
    };
    expect(ProjectVerifyConfigSchema.parse({ ui })).toEqual({ ui });
    expect(ProjectVerifyConfigSchema.safeParse({ ui: { url: "http://127.0.0.1" } }).success).toBe(
      true,
    );
    for (const url of ["http://example.com", "https://localhost:3000", "http://localhost.evil"]) {
      expect(ProjectVerifyConfigSchema.safeParse({ ui: { url } }).success).toBe(false);
    }
    const tooMany = Array.from({ length: 5 }, (_, i) => ({ name: `p${i}`, path: `/${i}` }));
    expect(ProjectVerifyConfigSchema.safeParse({ ui: { pages: tooMany } }).success).toBe(false);
    expect(
      ProjectVerifyConfigSchema.safeParse({ ui: { pages: [{ name: "Home", path: "/" }] } }).success,
    ).toBe(false);
    expect(ProjectVerifyConfigSchema.safeParse({ ui: { readyTimeoutMs: 500 } }).success).toBe(
      false,
    );
  });

  it("accepts a risk block with up to 50 critical globs and rejects anything else (K6)", () => {
    const risk = { critical: ["src/pricing/**", "config/"], autoMerge: false };
    expect(ProjectVerifyConfigSchema.parse({ risk })).toEqual({ risk });
    expect(ProjectVerifyConfigSchema.safeParse({ risk: {} }).success).toBe(true);
    const tooMany = Array.from({ length: 51 }, (_, i) => `src/p${i}/**`);
    expect(ProjectVerifyConfigSchema.safeParse({ risk: { critical: tooMany } }).success).toBe(
      false,
    );
    expect(ProjectVerifyConfigSchema.safeParse({ risk: { critical: [""] } }).success).toBe(false);
    expect(ProjectVerifyConfigSchema.safeParse({ risk: { level: "low" } }).success).toBe(false);
  });
});

describe("OperatorDecision (milestone 3 design 3.4)", () => {
  const decision = {
    schemaVersion: 1,
    taskId: "T-0001",
    decision: "approved",
    decidedBy: "operator",
    role: "operator",
    decidedAt: "2026-12-07T05:10:56.873Z",
    headSha: "abc",
    risk: null,
  };

  it("accepts an approval with and without the merge, and a change request with comments", () => {
    expect(OperatorDecisionSchema.parse(decision)).toEqual(decision);
    expect(
      OperatorDecisionSchema.safeParse({
        ...decision,
        merge: { baseBranch: "main", mergeSha: "def", strategy: "merge_commit" },
      }).success,
    ).toBe(true);
    expect(
      OperatorDecisionSchema.safeParse({
        ...decision,
        decision: "changes_requested",
        comments: "Return the uptime too.",
      }).success,
    ).toBe(true);
  });

  it("rejects another role, a risk value before milestone 4, another strategy, and unknown keys", () => {
    expect(OperatorDecisionSchema.safeParse({ ...decision, role: "user" }).success).toBe(false);
    expect(OperatorDecisionSchema.safeParse({ ...decision, risk: "low" }).success).toBe(false);
    expect(
      OperatorDecisionSchema.safeParse({
        ...decision,
        merge: { baseBranch: "main", mergeSha: "def", strategy: "squash" },
      }).success,
    ).toBe(false);
    expect(OperatorDecisionSchema.safeParse({ ...decision, extra: 1 }).success).toBe(false);
  });

  it("accepts a learning block in brain/factory.json and rejects unknown keys (milestone 5 K10)", () => {
    const learning = { enabled: false, autoApply: false };
    expect(ProjectVerifyConfigSchema.parse({ learning })).toEqual({ learning });
    expect(ProjectVerifyConfigSchema.safeParse({ learning: {} }).success).toBe(true);
    expect(ProjectVerifyConfigSchema.safeParse({ learning: { auto: true } }).success).toBe(false);
    expect(ProjectVerifyConfigSchema.safeParse({ learning: { enabled: "no" } }).success).toBe(
      false,
    );
  });
});
