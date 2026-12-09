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

  it("adds exactly two edges in milestone 4: automerge -> human_review and blocked -> risk (O12)", () => {
    expect(canTransition("automerge", "human_review")).toBe(true);
    expect(canTransition("blocked", "risk")).toBe(true);
    // risk -> verifying, risk -> building, and automerge -> risk are milestone 7 additions.
    expect([...ALLOWED_TRANSITIONS.risk].sort()).toEqual(
      ["automerge", "blocked", "building", "cancelled", "human_review", "verifying"].sort(),
    );
    expect([...ALLOWED_TRANSITIONS.automerge].sort()).toEqual(
      ["blocked", "cancelled", "human_review", "merged", "risk"].sort(),
    );
    // blocked -> verifying is the milestone 6 addition (design 4.1).
    expect([...ALLOWED_TRANSITIONS.blocked].sort()).toEqual(
      ["analyzing", "building", "cancelled", "reviewing", "risk", "verifying"].sort(),
    );
    // human_review -> risk is a milestone 7 addition.
    expect([...ALLOWED_TRANSITIONS.human_review].sort()).toEqual(
      ["blocked", "building", "cancelled", "merged", "risk"].sort(),
    );
  });

  it("adds the six edges of milestone 6 (design 4.1)", () => {
    const edges: [string, string][] = [
      ["previewing", "reviewing"],
      ["verifying", "analyzing"],
      ["previewing", "analyzing"],
      ["plan_ready", "reviewing"],
      ["plan_review", "reviewing"],
      ["blocked", "verifying"],
    ];
    for (const [from, to] of edges) {
      expect(canTransition(from as never, to as never), `${from} -> ${to}`).toBe(true);
    }
    expect([...ALLOWED_TRANSITIONS.previewing].sort()).toEqual(
      ["analyzing", "blocked", "building", "cancelled", "reviewing"].sort(),
    );
  });

  it("adds the nine edges of milestone 7 (design 4.2); awaiting_turn has no handler", () => {
    const edges: [string, string][] = [
      ["plan_ready", "awaiting_turn"],
      ["plan_review", "awaiting_turn"],
      ["awaiting_turn", "building"],
      ["building", "analyzing"],
      ["risk", "verifying"],
      ["risk", "building"],
      ["verifying", "risk"],
      ["automerge", "risk"],
      ["human_review", "risk"],
    ];
    for (const [from, to] of edges) {
      expect(canTransition(from as never, to as never), `${from} -> ${to}`).toBe(true);
    }
    expect([...ALLOWED_TRANSITIONS.awaiting_turn].sort()).toEqual(
      ["blocked", "building", "cancelled"].sort(),
    );
    expect(canTransition("queued", "awaiting_turn")).toBe(false);
    expect(canTransition("awaiting_turn", "reviewing")).toBe(false);
  });

  it("refuses edges that are not in the lifecycle", () => {
    expect(canTransition("queued", "building")).toBe(false);
    expect(canTransition("analyzing", "building")).toBe(false);
    expect(canTransition("awaiting_answers", "plan_ready")).toBe(false);
    expect(canTransition("verifying", "merged")).toBe(false);
    expect(canTransition("blocked", "approving")).toBe(false);
  });
});
