import { describe, expect, it } from "vitest";
import { combineRisk, maxRisk, RiskSchema } from "../src/risk.js";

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
    const risk = combineRisk(
      "T-0001",
      { level: "high", reasons: ["touches migrations/"] },
      { level: "low", reasons: ["looks trivial"] },
    );
    expect(risk.final).toBe("high");
  });

  it("lets the model raise the level", () => {
    const risk = combineRisk(
      "T-0001",
      { level: "low", reasons: [] },
      { level: "medium", reasons: ["new SQL query in a component"] },
    );
    expect(risk.final).toBe("medium");
  });

  it("rejects a risk.json whose final level is not the maximum", () => {
    const result = RiskSchema.safeParse({
      schemaVersion: 1,
      taskId: "T-0001",
      rules: { level: "high", reasons: [] },
      model: { level: "low", reasons: [] },
      final: "low",
    });
    expect(result.success).toBe(false);
  });
});
