import type { Spec } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { currentUnit, fixUnitId } from "../src/index.js";

const spec = {
  increments: [
    { id: "I1", title: "First", criteria: ["AC1"], usable: true },
    { id: "I2", title: "Second", criteria: ["AC2"], usable: true },
  ],
} as unknown as Spec;

describe("currentUnit", () => {
  it("is the increment at incrementIndex when no fix round is set", () => {
    const unit = currentUnit(spec, { incrementIndex: 1 });
    expect(unit).toMatchObject({ kind: "increment", id: "I2", index: 1 });
    if (unit.kind === "increment") expect(unit.increment.title).toBe("Second");
  });

  it("is the fix unit R<n> while fixRound is set, whatever the increment index", () => {
    expect(currentUnit(spec, { incrementIndex: 1, fixRound: 3 })).toEqual({
      kind: "fix",
      id: "R3",
      round: 3,
    });
    expect(fixUnitId(12)).toBe("R12");
  });

  it("throws on an increment index out of range", () => {
    expect(() => currentUnit(spec, { incrementIndex: 2 })).toThrow(/out of range/);
  });
});
