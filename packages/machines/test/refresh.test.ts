import type { SupervisorRefreshOutput } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { refreshCall, validateRefresh, WIRE_SCHEMAS } from "../src/index.js";
import { analyzeCall, planCall } from "../src/supervisor/prompt.js";
import { allowAll, analysis, brain, spec, task } from "./fixtures.js";

const output = (over: Partial<SupervisorRefreshOutput> = {}): SupervisorRefreshOutput => ({
  affectedFiles: [...spec.affectedFiles],
  captures: [],
  increments: [],
  criterionRoutes: [],
  reason: "Nothing changed for this plan.",
  ...over,
});

const call = (over: Partial<Parameters<typeof refreshCall>[0]> = {}) =>
  refreshCall({
    task,
    spec,
    planVersion: 2,
    changedOnBase: [
      { path: "app/orders/page.tsx", status: "modified", inPlan: true },
      { path: "README.md", status: "modified", inPlan: false },
    ],
    changedOnBaseCount: 2,
    mergedTasks: ["T-0007"],
    brain,
    cwd: "/ws",
    factoryBrainDir: "/brain",
    guard: allowAll,
    tools: ["Read", "Glob", "Grep"],
    validate: () => [],
    ...over,
  });

const systemOf = (c: ReturnType<typeof call>) => (c.systemPrompt as { text: string }).text;

describe("supervisor refresh mode (milestone 8 item 12)", () => {
  it("is a supervisor call in the plan step with its own wire schema", () => {
    const c = call();
    expect(c.machine).toBe("supervisor");
    expect(c.mode).toBe("refresh");
    expect(c.step).toBe("plan");
    expect(c.wireSchema).toBe(WIRE_SCHEMAS.supervisorRefresh);
  });

  it("gives the spec, the changed files, and says what it may not change", () => {
    const c = call();
    expect(c.prompt).toContain("plan version 2");
    expect(c.prompt).toContain('"in_plan": true');
    expect(c.prompt).toContain("README.md");
    expect(c.prompt).toContain("T-0007");
    expect(c.prompt).toContain(spec.goal);
    expect(c.prompt).toContain("There is no project map");
    expect(systemOf(c)).toContain("You may not change the goal, the scope");
    expect(systemOf(c)).not.toContain("{language}");
  });

  it("takes the project map of item 19 when there is one", () => {
    const c = call({ projectMap: "app/\n  orders/page.tsx" });
    expect(c.prompt).toContain("<project_map>\napp/\n  orders/page.tsx\n</project_map>");
    expect(c.prompt).not.toContain("There is no project map");
  });

  it("validates ids, captures, paths, and client-facing descriptions", () => {
    expect(validateRefresh(output(), { spec })).toEqual([]);
    expect(
      validateRefresh(output({ increments: [{ id: "I9", description: "x" }] }), { spec }),
    ).toEqual(["increment I9 is not in the plan; a refresh cannot add increments"]);
    expect(
      validateRefresh(output({ captures: [{ route: "orders", viewport: "both" }] }), { spec })[0],
    ).toContain("must start with /");
    expect(validateRefresh(output({ affectedFiles: ["../outside.ts"] }), { spec })).toHaveLength(1);
    expect(
      validateRefresh(
        output({
          increments: [
            { id: "I1", description: "Follow brain/decisions/0004-client-app-stack.md" },
          ],
        }),
        { spec },
      )[0],
    ).toContain("client-facing");
  });
});

describe("area effect in the prompts (milestone 8 item 8)", () => {
  it("defines areaEffect for the analysis and limits sensitiveAreas in the plan", () => {
    const analyze = analyzeCall({
      task,
      round: 1,
      history: [],
      brain,
      cwd: "/ws",
      factoryBrainDir: "/f",
      guard: allowAll,
      tools: [],
      validate: async () => [],
    });
    const plan = planCall({
      task,
      analysis: analysis(),
      history: [],
      brain,
      cwd: "/ws",
      factoryBrainDir: "/f",
      guard: allowAll,
      tools: [],
      validate: async () => [],
    });
    expect((analyze.systemPrompt as { text: string }).text).toContain(
      "Set areaEffect for every point",
    );
    expect((plan.systemPrompt as { text: string }).text).toContain(
      "list only the areas the change touches",
    );
    const wire = WIRE_SCHEMAS.supervisorAnalyze;
    const point = analysis().points[0];
    const { areaEffect: _e, ...old } = point ?? {};
    expect(wire.safeParse({ ...analysis(), points: [old] }).success).toBe(false);
  });
});
