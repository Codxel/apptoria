import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import type { AnalysisPoint } from "../src/analysis.js";
import {
  budgetSourceText,
  DEFAULT_BUDGET_BY_KIND,
  resolveTaskBudget,
} from "../src/budget-defaults.js";
import { type FactoryConfig, FactoryConfigSchema } from "../src/config.js";
import {
  LIGHT_MAX_DESCRIPTION_CHARS,
  LightRecordSchema,
  lightFallbackReasons,
  lightPathEligibility,
  lightPlanReasons,
  type SupervisorLightOutput,
  SupervisorLightWireSchema,
} from "../src/light-path.js";
import {
  adjustChangedScope,
  applyAdjust,
  type SupervisorAdjustOutput,
  SupervisorAdjustOutputSchema,
} from "../src/plan-adjust.js";
import {
  folderCounts,
  hasCode,
  MAX_PROJECT_MAP_CHARS,
  renderProjectMap,
  testFolders,
  webRoutes,
} from "../src/project-map.js";
import type { InternalQuestion } from "../src/questionnaire.js";
import {
  codeScopeChanged,
  isConfigPath,
  isDocPath,
  isServerPath,
  securityScopeChanged,
} from "../src/review-scope.js";
import { type Spec, SpecSchema } from "../src/spec.js";

function config(budget?: FactoryConfig["budget"]): FactoryConfig {
  const { budget: _ignored, ...base } = factoryConfig as FactoryConfig;
  return FactoryConfigSchema.parse({ ...base, ...(budget ? { budget } : {}) });
}

describe("default budget by task kind (milestone 8 item 23)", () => {
  it("has the decided defaults", () => {
    expect(DEFAULT_BUDGET_BY_KIND).toEqual({
      feature: 8,
      bugfix: 5,
      chore: 5,
      new_project: 25,
      brain: 2,
    });
  });

  it("lets --budget win, then the config table, then the built-in default", () => {
    const plain = config();
    expect(resolveTaskBudget(plain, "feature", 3)).toEqual({ usd: 3, source: "flag" });
    expect(resolveTaskBudget(plain, "new_project")).toEqual({ usd: 25, source: "kind_default" });
    expect(resolveTaskBudget(plain, "bugfix")).toEqual({ usd: 5, source: "kind_default" });
    const custom = config({ defaultByKind: { feature: 12 } });
    expect(resolveTaskBudget(custom, "feature")).toEqual({ usd: 12, source: "config_kind" });
    expect(resolveTaskBudget(custom, "chore")).toEqual({ usd: 5, source: "kind_default" });
  });

  it("says where the budget came from", () => {
    expect(budgetSourceText("feature", "flag")).toBe("from --budget");
    expect(budgetSourceText("chore", "kind_default")).toBe("default for chore");
    expect(budgetSourceText("feature", "config_kind")).toBe(
      "default for feature from budget.defaultByKind in the config",
    );
    expect(budgetSourceText("feature", "config_default")).toBe(
      "default from limits.taskBudgetUsd in the config",
    );
  });

  it("rejects a negative or unknown budget config key", () => {
    expect(() => config({ defaultByKind: { feature: -1 } })).toThrow();
    expect(() => config({ stepReserveUsd: { build: -1 } })).toThrow();
    expect(() =>
      config({ stepReserveUsd: { nope: 1 } as unknown as Record<"build", number> }),
    ).toThrow();
  });
});

describe("review scope (milestone 8 item 17)", () => {
  it("classifies docs, server files, and config files", () => {
    expect(isDocPath("README.md")).toBe(true);
    expect(isDocPath("docs/setup.txt")).toBe(true);
    expect(isDocPath("LICENSE")).toBe(true);
    expect(isDocPath("src/app.ts")).toBe(false);
    expect(isServerPath("src/api/orders.ts")).toBe(true);
    expect(isServerPath("app/orders/route.ts")).toBe(true);
    expect(isServerPath("server.js")).toBe(true);
    expect(isServerPath("src/components/Button.tsx")).toBe(false);
    expect(isConfigPath(".env.local")).toBe(true);
    expect(isConfigPath("next.config.mjs")).toBe(true);
    expect(isConfigPath("brain/factory.json")).toBe(true);
    expect(isConfigPath("src/components/Button.tsx")).toBe(false);
  });

  it("carries security for UI, style, copy, test, and doc changes", () => {
    expect(
      securityScopeChanged([
        "src/components/Button.tsx",
        "src/styles/main.css",
        "public/index.html",
        "test/button.test.ts",
        "docs/usage.md",
      ]),
    ).toBe(false);
  });

  it("reruns security for sensitive, manifest, lock, server, and config files", () => {
    expect(securityScopeChanged(["src/lib/auth.ts"])).toBe(true);
    expect(securityScopeChanged(["package.json"])).toBe(true);
    expect(securityScopeChanged(["pnpm-lock.yaml"])).toBe(true);
    expect(securityScopeChanged(["src/api/orders.ts"])).toBe(true);
    expect(securityScopeChanged([".env.example"])).toBe(true);
    // A test of a sensitive area is still only a test.
    expect(securityScopeChanged(["test/auth.test.ts"])).toBe(false);
  });

  it("reruns code for any file that is not a test or a doc", () => {
    expect(codeScopeChanged(["test/a.test.ts", "README.md"])).toBe(false);
    expect(codeScopeChanged(["src/a.ts"])).toBe(true);
    expect(codeScopeChanged(["public/index.html"])).toBe(true);
    expect(codeScopeChanged([])).toBe(false);
  });

  it("accepts Windows separators", () => {
    expect(securityScopeChanged(["src\\api\\orders.ts"])).toBe(true);
    expect(isDocPath("docs\\a.md")).toBe(true);
  });
});

describe("project map (milestone 8 item 19)", () => {
  const files = [
    "README.md",
    "package.json",
    "app/page.tsx",
    "app/(shop)/orders/page.tsx",
    "app/api/orders/route.ts",
    "src/lib/orders.ts",
    "src/lib/big.ts",
    "src/components/Button.tsx",
    "test/orders.test.ts",
    "brain/product.md",
  ];

  it("knows when a product has code", () => {
    expect(hasCode(files)).toBe(true);
    expect(hasCode(["README.md", "docs/a.md", "brain/x.ts"])).toBe(false);
  });

  it("lists the web routes without route groups", () => {
    expect(webRoutes(files)).toEqual([
      { route: "/", file: "app/page.tsx", kind: "page" },
      { route: "/api/orders", file: "app/api/orders/route.ts", kind: "api" },
      { route: "/orders", file: "app/(shop)/orders/page.tsx", kind: "page" },
    ]);
    expect(webRoutes(["pages/index.tsx", "pages/_app.tsx", "src/pages/api/a.ts"])).toEqual([
      { route: "/", file: "pages/index.tsx", kind: "page" },
      { route: "/api/a", file: "src/pages/api/a.ts", kind: "api" },
    ]);
  });

  it("counts folders and test folders", () => {
    const counts = folderCounts(files);
    expect(counts[0]).toMatchObject({ folder: "app/", files: 3 });
    expect(counts.at(-1)).toEqual({ folder: "(root files)", files: 2, sub: [] });
    expect(testFolders(files)).toEqual([{ folder: "test/", files: 1 }]);
  });

  it("renders the map with large files, scripts, and shared files", () => {
    const text = renderProjectMap({
      files,
      lines: { "src/lib/big.ts": 420, "src/lib/orders.ts": 40 },
      scripts: [{ path: "package.json", scripts: ["dev", "test"] }],
      shared: ["package.json"],
    });
    expect(text).toContain("Tracked files: 10");
    expect(text).toContain("- /orders app/(shop)/orders/page.tsx");
    expect(text).toContain("- /api/orders (api) app/api/orders/route.ts");
    expect(text).toContain("- src/lib/big.ts 420 lines");
    expect(text).not.toContain("src/lib/orders.ts 40 lines");
    expect(text).toContain("- package.json: dev, test");
    expect(text).toContain("Shared files (other tasks change them too): package.json");
  });

  it("stays under the size limit for a large product", () => {
    const many = Array.from({ length: 5000 }, (_, i) => `pkg${i % 300}/sub${i % 7}/file${i}.ts`);
    const routes = Array.from({ length: 400 }, (_, i) => `app/r${i}/page.tsx`);
    const text = renderProjectMap({ files: [...many, ...routes] });
    expect(text.length).toBeLessThanOrEqual(MAX_PROJECT_MAP_CHARS);
    expect(text).toContain("more");
  });
});

const point = (id: string, over: Partial<AnalysisPoint> = {}): AnalysisPoint =>
  ({
    id,
    topic: "behavior",
    statement: `Statement ${id}`,
    resolution: `Resolution ${id}`,
    source: { kind: "user", quote: "greeting" },
    impact: "low",
    areas: ["other"],
    areaEffect: "touches",
    ...over,
  }) as AnalysisPoint;

const plan = (increments: number, files = ["src/greet.ts"]) => ({
  goal: "A greeting helper.",
  stack: { name: "Node.js", reason: "The project uses it." },
  scope: ["Greeting"],
  outOfScope: [],
  acceptanceCriteria: Array.from({ length: increments }, (_, i) => ({
    id: `AC${i + 1}`,
    text: `Criterion ${i + 1}`,
    checkedBy: "test" as const,
    pointIds: ["P1"],
  })),
  increments: Array.from({ length: increments }, (_, i) => ({
    id: `I${i + 1}`,
    title: `Increment ${i + 1}`,
    criteria: [`AC${i + 1}`],
    usable: true,
    description: `Part ${i + 1}`,
  })),
  affectedFiles: files,
  captures: [],
  sensitiveAreas: [],
  contradictsBrain: [],
  language: "en",
});

const light = (
  over: {
    points?: AnalysisPoint[];
    questions?: InternalQuestion[];
    increments?: number;
    files?: string[];
  } = {},
): SupervisorLightOutput =>
  ({
    analysis: {
      summary: "A small helper.",
      points: over.points ?? [point("P1")],
      questions: over.questions ?? [],
      proposeClosing: false,
    },
    plan: plan(over.increments ?? 1, over.files),
  }) as SupervisorLightOutput;

describe("light path (milestone 8 item 18)", () => {
  const task = (
    over: Partial<{ kind: string; description: string; attachments: unknown[] }> = {},
  ) =>
    ({ kind: "feature", description: "Add a greeting helper.", attachments: [], ...over }) as never;
  const on = { enabled: true, hasCode: true };

  it("takes small tasks of a product that has code", () => {
    expect(lightPathEligibility(task(), on)).toEqual({ eligible: true });
    expect(
      lightPathEligibility(task({ kind: "bugfix", description: "x".repeat(2000) }), on),
    ).toEqual({ eligible: true });
    expect(lightPathEligibility(task({ kind: "chore" }), on)).toEqual({ eligible: true });
  });

  it("keeps the full path otherwise", () => {
    const reason = (t: never, input = on) => {
      const r = lightPathEligibility(t, input);
      return r.eligible ? "" : r.reason;
    };
    expect(reason(task(), { enabled: false, hasCode: true })).toBe("supervisor.lightPath is false");
    expect(reason(task(), { enabled: true, hasCode: false })).toBe("the product has no code yet");
    expect(reason(task({ kind: "new_project" }))).toBe("a new_project task takes the full path");
    expect(reason(task({ attachments: [{}] }))).toBe("the feature has attachments");
    expect(reason(task({ description: "x".repeat(LIGHT_MAX_DESCRIPTION_CHARS) }))).toContain(
      "600 characters or more",
    );
    expect(lightPathEligibility(task({ description: "x".repeat(599) }), on).eligible).toBe(true);
  });

  it("falls back on questions, sensitive areas, contradictions, and size", () => {
    expect(lightFallbackReasons(light())).toEqual([]);
    expect(lightFallbackReasons(light({ increments: 3 }))).toEqual([]);
    expect(lightFallbackReasons(light({ increments: 4 }))).toEqual(["4 increments (at most 3)"]);
    const many = Array.from({ length: 21 }, (_, i) => `src/f${i}.ts`);
    expect(lightFallbackReasons(light({ files: many }))).toEqual([
      "21 affected files (at most 20)",
    ]);
    expect(
      lightFallbackReasons(
        light({ points: [point("P1", { areas: ["auth"], areaEffect: "touches" })] }),
      ),
    ).toEqual(["a point touches a sensitive area (auth)"]);
    expect(
      lightFallbackReasons(
        light({
          points: [
            point("P1", {
              contradictsBrain: {
                layer: "project",
                path: "brain/decisions/0001-a.md",
                explanation: "x",
              },
            }),
          ],
        }),
      ),
    ).toEqual(["a contradiction with the brain"]);
    expect(lightFallbackReasons(light({ questions: [{ id: "Q1" } as InternalQuestion] }))).toEqual([
      "1 question for the requester",
    ]);
  });

  it("keeps questions apart from the plan reasons, so a light answer with questions is reused", () => {
    const asked = light({ questions: [{ id: "Q1" } as InternalQuestion], increments: 4 });
    expect(lightFallbackReasons(asked)).toEqual([
      "1 question for the requester",
      "4 increments (at most 3)",
    ]);
    expect(lightPlanReasons(asked)).toEqual(["4 increments (at most 3)"]);
    expect(lightPlanReasons(light({ questions: [{ id: "Q1" } as InternalQuestion] }))).toEqual([]);
  });

  it("records the round and the questions status, and still reads a record without a round", () => {
    const base = {
      schemaVersion: 1,
      taskId: "T-0001",
      reasons: [],
      projectMap: true,
      createdAt: "2026-12-10T10:00:00.000Z",
    };
    expect(LightRecordSchema.parse({ ...base, status: "applied" }).round).toBeUndefined();
    expect(LightRecordSchema.parse({ ...base, status: "questions", round: 1 }).status).toBe(
      "questions",
    );
  });

  it("has a strict wire schema with the analysis and the plan nested", () => {
    expect(SupervisorLightWireSchema.safeParse({ ...light(), extra: 1 }).success).toBe(false);
  });
});

describe("bounded adjust (milestone 8 item 20)", () => {
  const spec: Spec = SpecSchema.parse({
    schemaVersion: 1,
    taskId: "T-0001",
    ...plan(3),
  });
  const output = (over: Partial<SupervisorAdjustOutput> = {}): SupervisorAdjustOutput => ({
    needsFullReplan: false,
    reason: "Show the delivery date.",
    newIncrements: [],
    newCriteria: [],
    editedIncrements: [],
    affectedFiles: [...spec.affectedFiles],
    captures: [],
    ...over,
  });

  it("is a strict wire schema", () => {
    expect(SupervisorAdjustOutputSchema.safeParse(output()).success).toBe(true);
    expect(SupervisorAdjustOutputSchema.safeParse({ ...output(), goal: "x" }).success).toBe(false);
  });

  it("edits an increment not built yet and adds increments with criteria", () => {
    const r = applyAdjust(
      spec,
      output({
        editedIncrements: [
          { id: "I3", title: "Increment 3", description: "Part 3 with dates", criteria: ["AC3"] },
        ],
        newIncrements: [
          { id: "I4", title: "Dates", description: "Show the date", criteria: ["AC4"] },
        ],
        newCriteria: [
          { id: "AC4", text: "The date shows", checkedBy: "test", pointIds: ["P1"], route: "" },
        ],
      }),
      2,
    );
    expect(r.problems).toEqual([]);
    expect(r.spec.increments.map((i) => i.id)).toEqual(["I1", "I2", "I3", "I4"]);
    expect(r.spec.increments[2]?.description).toBe("Part 3 with dates");
    expect(r.spec.acceptanceCriteria.at(-1)).toEqual({
      id: "AC4",
      text: "The date shows",
      checkedBy: "test",
      pointIds: ["P1"],
    });
    expect(r.spec.goal).toBe(spec.goal);
    expect(adjustChangedScope(spec, r.spec, 2)).toBe(true);
  });

  it("refuses edits of built increments, too many increments, and wrong ids", () => {
    const inc = (id: string) => ({ id, title: id, description: id, criteria: ["AC1"] });
    expect(applyAdjust(spec, output({ editedIncrements: [inc("I1")] }), 2).problems).toContain(
      "increment I1 is built; it cannot be edited",
    );
    expect(applyAdjust(spec, output({ editedIncrements: [inc("I9")] }), 2).problems).toContain(
      "increment I9 is not in the plan",
    );
    expect(
      applyAdjust(spec, output({ newIncrements: [inc("I4"), inc("I5"), inc("I6")] }), 2).problems,
    ).toContain("3 new increments; an adjust adds at most 2");
    expect(applyAdjust(spec, output({ newIncrements: [inc("I5")] }), 2).problems).toContain(
      "new increment I5 must be I4",
    );
    expect(
      applyAdjust(
        spec,
        output({
          newCriteria: [{ id: "AC1", text: "x", checkedBy: "test", pointIds: [], route: "" }],
        }),
        2,
      ).problems,
    ).toContain("new criterion AC1 is already in the plan");
  });
});
