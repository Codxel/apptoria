import { TASK_STATES } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { ALLOWED_TRANSITIONS, canTransition } from "../src/index.js";

describe("ALLOWED_TRANSITIONS", () => {
  it("contains the lifecycle diagram edges used in milestones 1 and 2", () => {
    const edges: [string, string][] = [
      ["queued", "analyzing"],
      ["analyzing", "awaiting_answers"],
      ["awaiting_answers", "analyzing"],
      ["analyzing", "plan_ready"],
      ["plan_ready", "plan_review"],
      ["plan_ready", "building"],
      ["plan_review", "building"],
      ["plan_review", "analyzing"],
      ["plan_review", "cancelled"],
      ["building", "verifying"],
      ["verifying", "building"],
      ["verifying", "reviewing"],
      ["blocked", "building"],
      ["blocked", "analyzing"],
      ["blocked", "reviewing"],
    ];
    for (const [from, to] of edges) {
      expect(canTransition(from as never, to as never), `${from} -> ${to}`).toBe(true);
    }
  });

  it("lets any active state go to blocked and any non-terminal state be cancelled", () => {
    for (const state of TASK_STATES) {
      if (state === "done" || state === "cancelled") {
        expect(ALLOWED_TRANSITIONS[state]).toEqual([]);
        continue;
      }
      expect(canTransition(state, "cancelled")).toBe(true);
      expect(canTransition(state, "blocked")).toBe(state !== "blocked");
    }
  });

  it("refuses edges that are not in the lifecycle", () => {
    expect(canTransition("queued", "building")).toBe(false);
    expect(canTransition("analyzing", "building")).toBe(false);
    expect(canTransition("awaiting_answers", "plan_ready")).toBe(false);
    expect(canTransition("verifying", "merged")).toBe(false);
    expect(canTransition("blocked", "approving")).toBe(false);
  });
});
