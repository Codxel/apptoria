import { describe, expect, it } from "vitest";
import {
  combineRisk,
  effectiveModelLevel,
  maxRisk,
  RISK_LEVELS,
  RISK_MODEL_STATUSES,
  type Risk,
  type RiskLevel,
  type RiskModelResult,
  RiskSchema,
} from "../src/risk.js";

function parts(rules: RiskLevel, model: RiskModelResult): Omit<Risk, "final"> {
  return {
    schemaVersion: 1,
    taskId: "T-0001",
    round: 1,
    headSha: "abc",
    baseSha: "def",
    rulesVersion: 1,
    rules: { level: rules, reasons: [], hits: [] },
    model,
    stats: { files: 1, additions: 2, deletions: 0, patchTruncated: false },
    classifiedAt: "2026-12-07T05:10:56.873Z",
  };
}

const classified = (level: RiskLevel): RiskModelResult => ({
  status: "classified",
  level,
  reasons: ["why"],
});

describe("risk", () => {
  it("takes the highest level", () => {
    expect(maxRisk("low", "medium")).toBe("medium");
    expect(maxRisk("high", "low")).toBe("high");
    expect(maxRisk("low", "low")).toBe("low");
  });

  it("fails closed with no levels", () => {
    expect(maxRisk()).toBe("high");
  });

  it("never lets the model lower what the rules raised", () => {
    const risk = combineRisk(parts("high", classified("low")));
    expect(risk.final).toBe("high");
    expect(RiskSchema.parse(risk)).toEqual(risk);
  });

  it("lets the model raise the level", () => {
    const risk = combineRisk(parts("low", classified("medium")));
    expect(risk.final).toBe("medium");
    expect(RiskSchema.parse(risk)).toEqual(risk);
  });

  it("rejects a risk.json whose final level is not the maximum", () => {
    const result = RiskSchema.safeParse({ ...parts("high", classified("low")), final: "low" });
    expect(result.success).toBe(false);
  });
});

describe("RiskSchema (K3)", () => {
  it("requires final to be the maximum for every model status and level", () => {
    for (const status of RISK_MODEL_STATUSES) {
      for (const rules of RISK_LEVELS) {
        for (const modelLevel of [...RISK_LEVELS, undefined]) {
          const model: RiskModelResult = {
            status,
            reasons: [],
            ...(modelLevel ? { level: modelLevel } : {}),
          };
          const expected = maxRisk(rules, effectiveModelLevel(model, rules));
          for (const final of RISK_LEVELS) {
            const ok = RiskSchema.safeParse({ ...parts(rules, model), final }).success;
            expect(ok, `${status} ${rules} ${modelLevel} ${final}`).toBe(final === expected);
          }
        }
      }
    }
  });

  it("forces high when the model failed or was skipped for budget", () => {
    for (const status of ["failed", "skipped_budget", "skipped_rules_high"] as const) {
      expect(effectiveModelLevel({ status, reasons: [] }, "low")).toBe("high");
      expect(combineRisk(parts("low", { status, reasons: ["x"] })).final).toBe("high");
    }
  });

  it("counts a classification without a level as high", () => {
    expect(effectiveModelLevel({ status: "classified", reasons: [] }, "low")).toBe("high");
  });

  it("makes not_run equal to the rules", () => {
    for (const rules of RISK_LEVELS) {
      expect(combineRisk(parts(rules, { status: "not_run", reasons: [] })).final).toBe(rules);
    }
  });

  it("rejects unknown keys and a round below 1", () => {
    const risk = combineRisk(parts("low", classified("low")));
    expect(RiskSchema.safeParse({ ...risk, extra: 1 }).success).toBe(false);
    expect(RiskSchema.safeParse({ ...risk, round: 0 }).success).toBe(false);
    expect(
      RiskSchema.safeParse({ ...risk, model: { ...risk.model, status: "maybe" } }).success,
    ).toBe(false);
  });
});
