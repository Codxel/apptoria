import { describe, expect, it } from "vitest";
import {
  applyRefresh,
  PlanRefreshRecordSchema,
  refreshChangedNothing,
  refreshNeeded,
  type SupervisorRefreshOutput,
  SupervisorRefreshOutputSchema,
} from "../src/plan-refresh.js";
import {
  isSensitiveArea,
  sensitiveAreasOfFiles,
  supportedSensitiveAreas,
  touchedSensitiveAreas,
} from "../src/sensitive-paths.js";
import { type Spec, SpecSchema } from "../src/spec.js";

const spec: Spec = SpecSchema.parse({
  schemaVersion: 1,
  taskId: "T-0001",
  goal: "Drivers see their orders.",
  stack: { name: "Next.js", reason: "The existing codebase." },
  scope: ["Order list"],
  outOfScope: ["Payments"],
  acceptanceCriteria: [
    { id: "AC1", text: "The list shows the orders.", checkedBy: "test" },
    { id: "AC2", text: "The list fits a phone.", checkedBy: "screenshot", route: "/orders" },
  ],
  increments: [{ id: "I1", title: "Order list", criteria: ["AC1", "AC2"], usable: true }],
  affectedFiles: ["app/orders/page.tsx"],
  captures: [{ route: "/orders", viewport: "both" }],
});

const output = (over: Partial<SupervisorRefreshOutput> = {}): SupervisorRefreshOutput => ({
  affectedFiles: [...spec.affectedFiles],
  captures: spec.captures.map((c) => ({ route: c.route, viewport: c.viewport })),
  increments: [],
  criterionRoutes: [],
  reason: "Nothing to change.",
  ...over,
});

describe("plan refresh (milestone 8 item 12)", () => {
  it("is a strict wire schema", () => {
    expect(SupervisorRefreshOutputSchema.safeParse(output()).success).toBe(true);
    expect(SupervisorRefreshOutputSchema.safeParse({ ...output(), scope: ["x"] }).success).toBe(
      false,
    );
  });

  it("changes nothing when the supervisor keeps the plan", () => {
    const r = applyRefresh(spec, output());
    expect(r.problems).toEqual([]);
    expect(r.spec).toEqual(spec);
    expect(refreshChangedNothing(r.edits)).toBe(true);
  });

  it("edits only affected files, captures, increment descriptions, and criterion routes", () => {
    const r = applyRefresh(
      spec,
      output({
        affectedFiles: ["app/(shop)/orders/page.tsx", "src/lib/orders.ts"],
        captures: [{ route: "/shop/orders", viewport: "mobile", note: "the list" }],
        increments: [{ id: "I1", description: "Build the list in the new shop folder." }],
        criterionRoutes: [{ id: "AC2", route: "/shop/orders" }],
      }),
    );
    expect(r.problems).toEqual([]);
    expect(r.edits).toEqual({
      affectedFiles: true,
      captures: true,
      increments: ["I1"],
      routes: ["AC2"],
    });
    expect(r.spec.affectedFiles).toEqual(["app/(shop)/orders/page.tsx", "src/lib/orders.ts"]);
    expect(r.spec.increments[0]?.description).toBe("Build the list in the new shop folder.");
    expect(r.spec.acceptanceCriteria[1]?.route).toBe("/shop/orders");
    expect(r.spec.goal).toBe(spec.goal);
    expect(r.spec.scope).toEqual(spec.scope);
    expect(r.spec.acceptanceCriteria.map((c) => c.text)).toEqual(
      spec.acceptanceCriteria.map((c) => c.text),
    );
  });

  it("cannot add increments or criteria", () => {
    const r = applyRefresh(
      spec,
      output({
        increments: [{ id: "I2", description: "More." }],
        criterionRoutes: [
          { id: "AC9", route: "/x" },
          { id: "AC2", route: "/a" },
          { id: "AC2", route: "/b" },
        ],
      }),
    );
    expect(r.problems).toEqual([
      "increment I2 is not in the plan; a refresh cannot add increments",
      "criterion AC9 is not in the plan; a refresh cannot add criteria",
      "criterion AC2 is listed more than once",
    ]);
    expect(r.spec.increments).toHaveLength(1);
  });

  it("runs only when the branch moved and a plan path changed in a plan that still holds", () => {
    const turn = {
      refreshed: true,
      planBaseSha: "a",
      startBaseSha: "b",
      changed: [{ path: "app/orders/page.tsx" }],
      invalid: [],
    };
    expect(refreshNeeded(turn)).toBe(true);
    expect(refreshNeeded({ ...turn, changed: [] })).toBe(false);
    expect(refreshNeeded({ ...turn, refreshed: false })).toBe(false);
    expect(refreshNeeded({ ...turn, startBaseSha: "a" })).toBe(false);
    expect(refreshNeeded({ ...turn, invalid: ["V1"] })).toBe(false);
  });

  it("records a refresh", () => {
    expect(
      PlanRefreshRecordSchema.parse({
        schemaVersion: 1,
        taskId: "T-0001",
        planVersion: 1,
        planBaseSha: "a",
        startBaseSha: "b",
        status: "discarded",
        changedOnBase: ["app/orders/page.tsx"],
        changedOnBaseCount: 1,
        changedInPlan: ["app/orders/page.tsx"],
        projectMap: false,
        reason: "the refresh changed the scope of the plan",
        createdAt: "2026-12-10T00:00:00.000Z",
      }).status,
    ).toBe("discarded");
  });
});

describe("sensitive areas only when touched (milestone 8 item 8)", () => {
  it("counts only touching points; a point without areaEffect touches", () => {
    const areas = touchedSensitiveAreas([
      { areas: ["auth", "payments"], areaEffect: "excludes" },
      { areas: ["data_model", "ui"], areaEffect: "touches" },
      { areas: ["payments"] },
    ]);
    expect([...areas].sort()).toEqual(["data_model", "payments"]);
  });

  it("reads areas from file paths", () => {
    expect([...sensitiveAreasOfFiles(["src\\auth\\login.ts", "migrations/1.sql"])].sort()).toEqual([
      "auth",
      "data_model",
    ]);
    expect(isSensitiveArea("auth")).toBe(true);
    expect(isSensitiveArea("ui")).toBe(false);
  });

  it("drops a declared area no touching point and no affected file supports", () => {
    const r = supportedSensitiveAreas({
      sensitiveAreas: ["auth", "payments", "data_model", "auth"],
      affectedFiles: ["src/lib/session.ts"],
      points: [
        { areas: ["payments", "auth"], areaEffect: "excludes" },
        { areas: ["data_model"], areaEffect: "touches" },
      ],
    });
    expect(r.kept).toEqual(["auth", "data_model"]);
    expect(r.dropped).toEqual([
      {
        area: "payments",
        note: "Dropped payments: no analysis point that touches it and no affected file in it.",
      },
    ]);
  });

  it("stores dropped areas additively in the spec", () => {
    expect(spec.droppedSensitiveAreas).toBeUndefined();
    const withDropped = SpecSchema.parse({
      ...spec,
      droppedSensitiveAreas: [{ area: "payments", note: "n" }],
    });
    expect(withDropped.droppedSensitiveAreas).toHaveLength(1);
  });
});
