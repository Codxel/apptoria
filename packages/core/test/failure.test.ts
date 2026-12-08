import { describe, expect, it } from "vitest";
import {
  FAILURE_CAUSES,
  failureHint,
  NON_RETRYABLE,
  RunStateSchema,
  StepMetaSchema,
} from "../src/index.js";

describe("failure causes", () => {
  it("has one Operator-facing hint per cause", () => {
    for (const cause of FAILURE_CAUSES) expect(failureHint(cause).length).toBeGreaterThan(10);
    expect(failureHint("tool_refused")).toBe(
      "Not retried: a tool the step needs was refused. Retrying cannot succeed until the factory is updated.",
    );
    expect(failureHint("auth")).toBe(
      "Not retried: the provider rejected the key. Run apptoria status to see which variable is used.",
    );
  });

  it("marks exactly the causes no retry can fix", () => {
    expect([...NON_RETRYABLE].sort()).toEqual(["auth", "billing", "engine_config", "tool_refused"]);
  });
});

describe("failure fields in run.json and meta.json", () => {
  const run = {
    schemaVersion: 1,
    taskId: "T-0001",
    tenantId: "local",
    projectId: "shop",
    round: 1,
    roundStatus: "open",
    planVersion: 0,
    incrementIndex: 0,
    attempt: 1,
  };
  const lastFailure = {
    step: "analyze",
    machine: "supervisor",
    cause: "tool_refused",
    fingerprint: "abc",
    count: 2,
    costUsd: 1.2,
  };

  it("accepts lastFailure and rejects a bad one", () => {
    expect(RunStateSchema.parse({ ...run, lastFailure }).lastFailure).toEqual(lastFailure);
    expect(
      RunStateSchema.safeParse({ ...run, lastFailure: { ...lastFailure, count: 0 } }).success,
    ).toBe(false);
    expect(
      RunStateSchema.safeParse({ ...run, lastFailure: { ...lastFailure, cause: "bad" } }).success,
    ).toBe(false);
    expect(RunStateSchema.safeParse(run).success).toBe(true);
  });

  it("accepts cause and denied in a step meta, at most 20 denied entries", () => {
    const meta = {
      schemaVersion: 1,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "shop",
      step: "analyze",
      machine: "supervisor",
      attempt: 1,
      model: "claude-fable-5-2",
      modelsUsed: [],
      promptVersion: "abc",
      startedAt: "2026-12-07T00:00:00.000Z",
      finishedAt: "2026-12-07T00:00:01.000Z",
      durationMs: 1000,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      costUsd: 0,
      numTurns: 1,
      result: "invalid_output",
      deniedToolCalls: 1,
      cause: "tool_refused",
      denied: [{ tool: "StructuredOutput", ruleId: "engine_permission" }],
    };
    expect(StepMetaSchema.parse(meta).cause).toBe("tool_refused");
    const many = Array.from({ length: 21 }, () => ({ tool: "Read", ruleId: "G3" }));
    expect(StepMetaSchema.safeParse({ ...meta, denied: many }).success).toBe(false);
  });
});
