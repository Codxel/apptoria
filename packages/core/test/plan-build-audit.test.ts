import { describe, expect, it } from "vitest";
import {
  ArtifactEntrySchema,
  CostSummarySchema,
  RunEventSchema,
  RunStateSchema,
  StepMetaSchema,
} from "../src/audit.js";
import { BuilderOutputSchema, BuildReportSchema, CiReportSchema } from "../src/build.js";
import { PlanApprovalSchema } from "../src/plan.js";
import { SpecSchema, SupervisorPlanOutputSchema, validateSpec } from "../src/spec.js";

const at = "2026-12-06T00:00:00.000Z";

function roundTrip<T>(schema: { parse: (v: unknown) => T }, value: unknown): T {
  return schema.parse(JSON.parse(JSON.stringify(value)));
}

describe("PlanApproval", () => {
  const approval = {
    schemaVersion: 1,
    audience: "internal",
    taskId: "T-0001",
    planVersion: 1,
    planSha256: "a".repeat(64),
    required: true,
    reasons: ["auth", "unanswered_assumptions"],
    decision: "approved",
    decidedBy: "operator",
    role: "operator",
    decidedAt: at,
  };

  it("accepts a required approval decided by the Operator", () => {
    expect(roundTrip(PlanApprovalSchema, approval)).toEqual(approval);
  });

  it("accepts an automatic approval when none is required", () => {
    const auto = { ...approval, required: false, reasons: [], decision: "auto", role: "system" };
    expect(PlanApprovalSchema.safeParse(auto).success).toBe(true);
  });

  it("rejects a plan that needs no approval but is not auto by the system", () => {
    expect(PlanApprovalSchema.safeParse({ ...approval, required: false }).success).toBe(false);
    expect(
      PlanApprovalSchema.safeParse({ ...approval, required: false, decision: "auto" }).success,
    ).toBe(false);
    expect(
      PlanApprovalSchema.safeParse({ ...approval, required: false, role: "system" }).success,
    ).toBe(false);
  });

  it("rejects an automatic approval of a plan that needs approval", () => {
    expect(
      PlanApprovalSchema.safeParse({ ...approval, decision: "auto", role: "system" }).success,
    ).toBe(false);
  });

  it("requires comments to keep refining", () => {
    expect(PlanApprovalSchema.safeParse({ ...approval, decision: "refine" }).success).toBe(false);
    expect(
      PlanApprovalSchema.safeParse({ ...approval, decision: "refine", comments: "  " }).success,
    ).toBe(false);
    expect(
      PlanApprovalSchema.safeParse({
        ...approval,
        decision: "refine",
        comments: "Drivers also need a map",
      }).success,
    ).toBe(true);
  });

  it("accepts a cancellation", () => {
    expect(PlanApprovalSchema.safeParse({ ...approval, decision: "cancelled" }).success).toBe(true);
  });

  it("validates the plan hash, version and reasons", () => {
    expect(PlanApprovalSchema.safeParse({ ...approval, planSha256: "abc" }).success).toBe(false);
    expect(PlanApprovalSchema.safeParse({ ...approval, planVersion: 0 }).success).toBe(false);
    expect(PlanApprovalSchema.safeParse({ ...approval, reasons: ["vibes"] }).success).toBe(false);
  });
});

describe("BuilderOutput and BuildReport", () => {
  const output = {
    status: "completed",
    summary: "Added the driver model.",
    testsAdded: ["test/driver.test.ts"],
    criteriaCovered: [{ criterionId: "AC1", tests: ["test/driver.test.ts"] }],
    scopeQuestions: [],
  };

  it("accepts a valid output and rejects extra keys", () => {
    expect(BuilderOutputSchema.safeParse(output).success).toBe(true);
    expect(BuilderOutputSchema.safeParse({ ...output, commits: [] }).success).toBe(false);
    expect(
      BuilderOutputSchema.safeParse({
        ...output,
        criteriaCovered: [{ criterionId: "AC1", tests: [] }],
      }).success,
    ).toBe(false);
  });

  it("round trips a build report", () => {
    const report = {
      ...output,
      schemaVersion: 1,
      taskId: "T-0001",
      incrementId: "I1",
      attempt: 1,
      branch: "factory/T-0001-drivers",
      baseSha: "b".repeat(40),
      headShaBefore: "b".repeat(40),
      headShaAfter: "c".repeat(40),
      commits: [{ sha: "c".repeat(40), subject: "feat(T-0001): driver model" }],
      filesChanged: ["src/driver.ts"],
    };
    expect(roundTrip(BuildReportSchema, report)).toEqual(report);
  });
});

describe("CiReport", () => {
  const check = (name: string, status: string) => ({
    name,
    status,
    durationMs: 10,
    outputTail: "",
  });
  const report = {
    schemaVersion: 1,
    taskId: "T-0001",
    incrementId: "I1",
    attempt: 1,
    headSha: "c".repeat(40),
    commandsResolvedFrom: "base",
    checks: [check("commit", "passed"), check("lint", "skipped"), check("test", "passed")],
    passed: true,
  };

  it("accepts passed when no check failed", () => {
    expect(roundTrip(CiReportSchema, report)).toEqual(report);
  });

  it("accepts failed when a check failed", () => {
    const failed = {
      ...report,
      checks: [...report.checks, { ...check("types", "failed"), exitCode: 2, command: "tsc" }],
      passed: false,
    };
    expect(CiReportSchema.safeParse(failed).success).toBe(true);
  });

  it("rejects passed with a failed check", () => {
    const result = CiReportSchema.safeParse({
      ...report,
      checks: [check("test", "failed")],
      passed: true,
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(["passed"]);
  });

  it("rejects failed when no check failed", () => {
    expect(CiReportSchema.safeParse({ ...report, passed: false }).success).toBe(false);
  });

  it("caps the output tail at 8 KB", () => {
    const long = {
      ...report,
      checks: [{ ...check("test", "passed"), outputTail: "x".repeat(8193) }],
    };
    expect(CiReportSchema.safeParse(long).success).toBe(false);
  });
});

describe("StepMeta, RunEvent, RunState round trip", () => {
  it("StepMeta", () => {
    const meta = {
      schemaVersion: 1,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "demo",
      step: "analyze",
      machine: "supervisor",
      mode: "analyze",
      round: 1,
      attempt: 1,
      model: "claude-fable-5-2",
      modelsUsed: ["claude-fable-5-2", "claude-opus-5-5"],
      fallback: { from: "claude-fable-5-2", to: "claude-opus-5-5", reason: "refusal" },
      promptVersion: "abc123",
      startedAt: at,
      finishedAt: at,
      durationMs: 1200,
      tokens: { input: 10, output: 20, cacheRead: 0, cacheCreation: 5 },
      costUsd: 0.12,
      numTurns: 3,
      result: "success",
      deniedToolCalls: 0,
    };
    expect(roundTrip(StepMetaSchema, meta)).toEqual(meta);
    expect(StepMetaSchema.safeParse({ ...meta, machine: "intern" }).success).toBe(false);
    expect(StepMetaSchema.safeParse({ ...meta, attempt: 0 }).success).toBe(false);
    expect(StepMetaSchema.safeParse({ ...meta, result: "ok" }).success).toBe(false);
    expect(StepMetaSchema.safeParse({ ...meta, tokens: { input: 1 } }).success).toBe(false);
  });

  it("RunEvent", () => {
    const transition = {
      schemaVersion: 1,
      at,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "demo",
      type: "transition",
      from: null,
      to: "queued",
    };
    expect(roundTrip(RunEventSchema, transition)).toEqual(transition);
    const denied = {
      ...transition,
      type: "hook_denied",
      from: undefined,
      to: undefined,
      machine: "builder",
      note: "git push",
      data: { ruleId: "B6", tool: "Bash" },
    };
    const { from: _f, to: _t, ...deniedClean } = denied;
    expect(roundTrip(RunEventSchema, deniedClean)).toEqual(deniedClean);
    expect(RunEventSchema.safeParse({ ...transition, to: "flying" }).success).toBe(false);
    expect(RunEventSchema.safeParse({ ...transition, type: "other" }).success).toBe(false);
  });

  it("RunState", () => {
    const state = {
      schemaVersion: 1,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "demo",
      workspace: {
        path: "/work/T-0001",
        branch: "factory/T-0001-drivers",
        baseRef: "main",
        baseSha: "b".repeat(40),
      },
      round: 2,
      roundStatus: "planned",
      planVersion: 1,
      pendingFeedback: "Add a map",
      incrementIndex: 0,
      attempt: 2,
      lastCiFailure: "03-verify/I1-a1/ci-report.json",
      blockedFrom: "building",
    };
    expect(roundTrip(RunStateSchema, state)).toEqual(state);
    const fresh = {
      schemaVersion: 1,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "demo",
      round: 0,
      roundStatus: "none",
      planVersion: 0,
      incrementIndex: 0,
      attempt: 1,
    };
    expect(roundTrip(RunStateSchema, fresh)).toEqual(fresh);
    expect(RunStateSchema.safeParse({ ...fresh, roundStatus: "done" }).success).toBe(false);
    expect(RunStateSchema.safeParse({ ...fresh, attempt: 0 }).success).toBe(false);
  });

  it("CostSummary and ArtifactEntry", () => {
    const cost = {
      schemaVersion: 1,
      taskId: "T-0001",
      budgetUsd: 10,
      totalUsd: 1.5,
      supervisorUsd: 1,
      byMachine: { supervisor: 1, builder: 0.5 },
      activeDurationMs: 60000,
    };
    expect(roundTrip(CostSummarySchema, cost)).toEqual(cost);
    const entry = {
      path: "00-analysis/plan.md",
      audience: "client",
      sha256: "d",
      bytes: 10,
      createdAt: at,
    };
    expect(roundTrip(ArtifactEntrySchema, entry)).toEqual(entry);
    expect(ArtifactEntrySchema.safeParse({ ...entry, audience: "public" }).success).toBe(false);
  });
});

describe("Spec additions", () => {
  const v1 = {
    schemaVersion: 1,
    taskId: "T-0001",
    goal: "Driver accounts",
    stack: { name: "Next.js", reason: "Factory default" },
    scope: ["Driver login"],
    outOfScope: [],
    acceptanceCriteria: [{ id: "AC1", text: "A driver can log in", checkedBy: "test" }],
    increments: [{ id: "I1", title: "Login", criteria: ["AC1"], usable: true }],
    affectedFiles: [],
  };

  it("keeps an old v1 document valid and fills the defaults", () => {
    const spec = SpecSchema.parse(v1);
    expect(spec.sensitiveAreas).toEqual([]);
    expect(spec.contradictsBrain).toEqual([]);
    expect(spec.acceptanceCriteria[0]?.pointIds).toEqual([]);
    expect(spec.language).toBeUndefined();
    expect(spec.increments[0]?.description).toBeUndefined();
    expect(spec.captures).toEqual([]);
    expect(spec.acceptanceCriteria[0]?.route).toBeUndefined();
  });

  it("accepts the new fields", () => {
    const spec = {
      ...v1,
      acceptanceCriteria: [{ ...v1.acceptanceCriteria[0], pointIds: ["P1"] }],
      increments: [{ ...v1.increments[0], description: "Login screen" }],
      captures: [],
      sensitiveAreas: ["auth"],
      contradictsBrain: [
        { layer: "project", path: "brain/decisions/0002-db.md", explanation: "Other database" },
      ],
      language: "es",
    };
    expect(roundTrip(SpecSchema, spec)).toEqual(spec);
    expect(SpecSchema.safeParse({ ...spec, sensitiveAreas: ["ui"] }).success).toBe(false);
  });

  it("plan output omits the envelope", () => {
    const { schemaVersion: _s, taskId: _t, ...output } = v1;
    expect(SupervisorPlanOutputSchema.safeParse(output).success).toBe(true);
  });
});

describe("validateSpec", () => {
  const ac1 = { id: "AC1", text: "a", checkedBy: "test" as const, pointIds: [] };
  const ac2 = { id: "AC2", text: "b", checkedBy: "test" as const, pointIds: [] };
  const i1 = { id: "I1", title: "one", criteria: ["AC1"], usable: true };
  const i2 = { id: "I2", title: "two", criteria: ["AC2"], usable: true };
  const criteria = [ac1, ac2];
  const increments = [i1, i2];

  it("accepts a consistent spec", () => {
    expect(validateSpec({ acceptanceCriteria: criteria, increments })).toEqual([]);
  });

  it("requires increments in build order", () => {
    expect(validateSpec({ acceptanceCriteria: criteria, increments: [i2, i1] })).toContain(
      "increment ids must be in build order (I1, I2, ...)",
    );
  });

  it("reports duplicate criterion ids", () => {
    expect(validateSpec({ acceptanceCriteria: [ac1, ac2, ac1], increments })).toContain(
      "acceptance criterion ids must be unique",
    );
  });

  it("reports duplicate increment ids", () => {
    expect(
      validateSpec({ acceptanceCriteria: criteria, increments: [i1, { ...i2, id: "I1" }] }),
    ).toContain("increment ids must be unique");
  });

  it("reports an unknown criterion id", () => {
    const i3 = { id: "I3", title: "three", criteria: ["AC9"], usable: true };
    expect(validateSpec({ acceptanceCriteria: criteria, increments: [i1, i2, i3] })).toContain(
      "I3 lists unknown criterion AC9",
    );
  });

  it("reports an uncovered criterion", () => {
    expect(validateSpec({ acceptanceCriteria: criteria, increments: [i1] })).toContain(
      "AC2 is not covered by any increment",
    );
  });
});
