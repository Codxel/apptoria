import { describe, expect, it } from "vitest";
import { autoMergeLine } from "../src/doctor.js";
import { gateSummary } from "../src/status.js";

describe("status of the risk gate (milestone 8 items 13 and 14)", () => {
  it("names the bounded condition that failed first", () => {
    expect(
      gateSummary({
        conclusion: "action_required",
        blockers: ["risk_medium"],
        boundedMedium: { eligible: false, failed: "review", detail: "2 review rounds" },
      }),
    ).toBe("action_required: the change is medium risk, 2 review rounds");
    expect(
      gateSummary({ conclusion: "success", blockers: [], boundedMedium: { eligible: true } }),
    ).toBe("success (medium risk within the bounds)");
    expect(gateSummary({ conclusion: "action_required", blockers: ["operator_accepted"] })).toBe(
      "action_required: a review finding was accepted without a change",
    );
    expect(gateSummary({ conclusion: "success", blockers: [] })).toBe("success");
  });

  it("says in doctor whether medium changes can merge on their own", () => {
    expect(autoMergeLine({ autoMergeOff: false })).toContain("bounded medium risk too");
  });
});
