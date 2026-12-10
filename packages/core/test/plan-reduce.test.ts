import { describe, expect, it } from "vitest";
import {
  applyReduce,
  PlanReduceRecordSchema,
  type SupervisorReduceOutput,
  SupervisorReduceOutputSchema,
} from "../src/plan-reduce.js";
import { type Spec, SpecSchema } from "../src/spec.js";

/** `resume --reduce-scope` (decision 0030): the rules checked in code. */

const spec: Spec = SpecSchema.parse({
  schemaVersion: 1,
  taskId: "T-0001",
  goal: "Orders can be filtered.",
  stack: { name: "Node.js", reason: "The product uses it." },
  scope: ["A filter by status", "A filter by date", "A saved filter"],
  outOfScope: ["Exports"],
  acceptanceCriteria: [
    { id: "AC1", text: "The list filters by status", checkedBy: "test", pointIds: ["P1"] },
    { id: "AC2", text: "The list filters by date range", checkedBy: "test", pointIds: ["P2"] },
    { id: "AC3", text: "The date filter remembers the range", checkedBy: "test", pointIds: ["P2"] },
    { id: "AC4", text: "A filter can be saved and reused", checkedBy: "test", pointIds: ["P3"] },
  ],
  increments: [
    { id: "I1", title: "Status filter", criteria: ["AC1"], usable: true, description: "Status" },
    { id: "I2", title: "Date filter", criteria: ["AC2", "AC3"], usable: true },
    { id: "I3", title: "Saved filters", criteria: ["AC4"], usable: true, description: "Save" },
  ],
  affectedFiles: ["src/orders.mjs", "src/dates.mjs", "src/saved.mjs"],
  captures: [
    { route: "/orders", viewport: "both" },
    { route: "/saved", viewport: "desktop" },
  ],
});

/** The plan as the supervisor would return it unchanged. */
function same(): SupervisorReduceOutput {
  return {
    reason: "Nothing.",
    increments: spec.increments.map((i) => ({
      id: i.id,
      title: i.title,
      description: i.description ?? "",
      criteria: [...i.criteria],
    })),
    acceptanceCriteria: spec.acceptanceCriteria.map((c) => ({ id: c.id, text: c.text })),
    scope: [...spec.scope],
    outOfScope: [...spec.outOfScope],
    affectedFiles: [...spec.affectedFiles],
    captures: spec.captures.map((c) => ({ route: c.route, viewport: c.viewport, note: "" })),
  };
}

/** I3 and AC4 dropped, with their scope line, file, and capture; a line added to out of scope. */
function dropSaved(): SupervisorReduceOutput {
  const out = same();
  return {
    ...out,
    reason: "The Operator leaves saved filters out.",
    increments: out.increments.slice(0, 2),
    acceptanceCriteria: out.acceptanceCriteria.slice(0, 3),
    scope: out.scope.slice(0, 2),
    outOfScope: [...out.outOfScope, "Saved filters"],
    affectedFiles: out.affectedFiles.slice(0, 2),
    captures: out.captures.slice(0, 1),
  };
}

describe("applyReduce", () => {
  it("is a strict wire schema", () => {
    expect(SupervisorReduceOutputSchema.safeParse(same()).success).toBe(true);
    expect(SupervisorReduceOutputSchema.safeParse({ ...same(), goal: "x" }).success).toBe(false);
  });

  it("drops an increment not built with what only it needed", () => {
    const r = applyReduce(spec, dropSaved(), 1);
    expect(r.problems).toEqual([]);
    expect(r.dropped).toEqual([{ id: "I3", title: "Saved filters" }]);
    expect(r.shrunk).toEqual([]);
    expect(r.droppedCriteria).toEqual(["AC4"]);
    expect(r.spec.increments.map((i) => i.id)).toEqual(["I1", "I2"]);
    expect(r.spec.outOfScope).toEqual(["Exports", "Saved filters"]);
    expect(r.spec.captures).toEqual([{ route: "/orders", viewport: "both" }]);
    // Fields the reduction never touches come from the plan.
    expect(r.spec.goal).toBe(spec.goal);
    expect(r.spec.acceptanceCriteria[0]).toEqual(spec.acceptanceCriteria[0]);
  });

  it("shrinks an increment not built: fewer criteria, and a criterion narrowed", () => {
    const out = dropSaved();
    out.increments[1] = { id: "I2", title: "Date filter", description: "", criteria: ["AC2"] };
    out.acceptanceCriteria = [
      { id: "AC1", text: "The list filters by status" },
      { id: "AC2", text: "The list filters by one day" },
    ];
    const r = applyReduce(spec, out, 1);
    expect(r.problems).toEqual([]);
    expect(r.shrunk).toEqual([
      { id: "I2", title: "Date filter", removedCriteria: ["AC3"], narrowedCriteria: ["AC2"] },
    ]);
    expect(r.droppedCriteria).toEqual(["AC3", "AC4"]);
    expect(r.spec.acceptanceCriteria.find((c) => c.id === "AC2")).toMatchObject({
      text: "The list filters by one day",
      checkedBy: "test",
      pointIds: ["P2"],
    });
  });

  it("keeps built increments frozen", () => {
    const out = dropSaved();
    out.increments[0] = {
      ...(out.increments[0] as SupervisorReduceOutput["increments"][number]),
      title: "Filters",
    };
    out.acceptanceCriteria[0] = { id: "AC1", text: "The list filters" };
    expect(applyReduce(spec, out, 1).problems).toEqual([
      'built increment I1 has another title; keep "Status filter"',
      "criterion AC1 belongs to a built increment; keep its text",
    ]);
    const without = dropSaved();
    without.increments = without.increments.slice(1);
    expect(applyReduce(spec, without, 1).problems).toContain(
      'built increment I1 "Status filter" must come at position 1, unchanged',
    );
    // Two built increments: I2 cannot be dropped or shrunk either.
    const shrunk = dropSaved();
    shrunk.increments[1] = { id: "I2", title: "Date filter", description: "", criteria: ["AC2"] };
    expect(applyReduce(spec, shrunk, 2).problems).toContain(
      "built increment I2 has another criteria list; keep AC2, AC3",
    );
  });

  it("refuses anything added", () => {
    const out = dropSaved();
    out.increments.push({ id: "I4", title: "Export", description: "", criteria: ["AC5"] });
    out.acceptanceCriteria.push({ id: "AC5", text: "Exports work" });
    out.increments[1] = {
      id: "I2",
      title: "Date filter",
      description: "",
      criteria: ["AC2", "AC4"],
    };
    out.acceptanceCriteria.push({ id: "AC4", text: "A filter can be saved and reused" });
    out.scope.push("Exports");
    out.affectedFiles.push("src/export.mjs");
    out.captures.push({ route: "/export", viewport: "both", note: "" });
    const problems = applyReduce(spec, out, 1).problems;
    expect(problems).toEqual(
      expect.arrayContaining([
        "increment I4 is not in the plan; a reduction adds no increment",
        "criterion AC5 is not in the plan; a reduction adds no criterion",
        "increment I2 lists AC4, which it did not list before; a reduction only removes criteria",
        'scope line "Exports" is not in the plan; keep scope lines word for word',
        "affected file src/export.mjs is not in the plan; a reduction adds no file",
        "capture /export (both) is not in the plan; a reduction adds none",
      ]),
    );
  });

  it("keeps the plan order and every out-of-scope line, and needs a real reduction", () => {
    const swapped = same();
    swapped.increments = [
      swapped.increments[0],
      swapped.increments[2],
      swapped.increments[1],
    ] as never;
    swapped.acceptanceCriteria = swapped.acceptanceCriteria.slice();
    expect(applyReduce(spec, swapped, 1).problems).toContain(
      "increment I2 is out of plan order; keep the plan's order",
    );
    const lost = dropSaved();
    lost.outOfScope = ["Saved filters"];
    expect(applyReduce(spec, lost, 1).problems).toContain('out-of-scope line "Exports" must stay');
    expect(applyReduce(spec, same(), 1).problems).toEqual([
      "nothing was dropped or shrunk; the reduced plan must leave something out",
    ]);
  });

  it("refuses a plan that breaks the spec rules (a criterion no increment lists)", () => {
    const out = dropSaved();
    out.acceptanceCriteria.push({ id: "AC4", text: "A filter can be saved and reused" });
    expect(applyReduce(spec, out, 1).problems).toContain("AC4 is not covered by any increment");
  });
});

describe("PlanReduceRecordSchema", () => {
  it("records the Operator's words and what was dropped", () => {
    const record = PlanReduceRecordSchema.parse({
      schemaVersion: 1,
      taskId: "T-0001",
      planVersion: 1,
      newPlanVersion: 2,
      status: "applied",
      text: "Leave saved filters out",
      by: "operator",
      builtCount: 1,
      dropped: [{ id: "I3", title: "Saved filters" }],
      shrunk: [],
      droppedCriteria: ["AC4"],
      createdAt: "2026-12-10T10:00:00.000Z",
    });
    expect(record.text).toBe("Leave saved filters out");
  });
});
