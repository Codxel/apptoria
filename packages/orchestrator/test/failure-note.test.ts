import { describe, expect, it } from "vitest";
import {
  denialSummary,
  failureFingerprint,
  MAX_FAILURE_NOTE,
  nextLastFailure,
  stepFailureNote,
} from "../src/failure-note.js";

describe("stepFailureNote", () => {
  it("names the reason, the cause, the errors, the denials, and the hint", () => {
    const note = stepFailureNote(
      "Analysis round 1 failed",
      {
        reason: "invalid_output",
        cause: "tool_refused",
        errors: ["the result has no structured output"],
      },
      [
        { tool: "StructuredOutput", ruleId: "engine_permission" },
        { tool: "Read", ruleId: "G3" },
        { tool: "StructuredOutput", ruleId: "engine_permission" },
      ],
    );
    expect(note).toBe(
      "Analysis round 1 failed (invalid_output, cause tool_refused): the result has no structured output. " +
        "Denied tool calls: StructuredOutput x2 (engine_permission), Read x1 (G3). " +
        "Not retried: a tool the step needs was refused. Retrying cannot succeed until the factory is updated.",
    );
  });

  it("adds the repeat line from the second time and stays within 900 characters", () => {
    const note = stepFailureNote(
      "Planning failed",
      { reason: "error", cause: "unknown", errors: ["x".repeat(2000)] },
      [],
      { count: 3, costUsd: 1.5 },
    );
    expect(note.length).toBeLessThanOrEqual(MAX_FAILURE_NOTE);
    expect(note).toMatch(/Same failure 3 times \(\$1\.50 spent on it\)\.$/);
    expect(note).toContain("...");
    expect(
      stepFailureNote("P", { reason: "error", cause: "unknown", errors: ["a"] }, [], {
        count: 1,
        costUsd: 1,
      }),
    ).not.toContain("Same failure");
  });

  it("summarizes denials in order of first appearance", () => {
    expect(denialSummary([{ tool: "Bash", ruleId: "G7" }])).toBe("Bash x1 (G7)");
  });
});

describe("lastFailure bookkeeping", () => {
  const failure = {
    step: "analyze" as const,
    machine: "supervisor" as const,
    cause: "tool_refused" as const,
    errors: ["refused after 12 turns"],
    costUsd: 0.5,
  };

  it("ignores digits in the fingerprint", () => {
    expect(failureFingerprint(["refused after 12 turns"])).toBe(
      failureFingerprint(["refused after 9 turns"]),
    );
    expect(failureFingerprint(["a"])).not.toBe(failureFingerprint(["b"]));
  });

  it("counts the same failure and restarts on a different one", () => {
    const first = nextLastFailure(undefined, failure);
    expect(first).toMatchObject({ count: 1, costUsd: 0.5 });
    const second = nextLastFailure(first, { ...failure, errors: ["refused after 3 turns"] });
    expect(second).toMatchObject({ count: 2, costUsd: 1 });
    expect(nextLastFailure(second, { ...failure, step: "plan" }).count).toBe(1);
    expect(nextLastFailure(second, { ...failure, errors: ["other"] }).count).toBe(1);
  });
});
