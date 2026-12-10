import type { BrainLayer, SupervisorAdjustOutput } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import factoryConfig from "../../../factory.config.js";
import { FakeAgentRunner } from "../../adapters/src/index.js";
import { riskFixture } from "../../core/test/risk-fixture.js";
import { guardFor, riskClassifierPolicy } from "../../hooks/src/index.js";
import {
  adjustCall,
  applyFormatLimits,
  builderCall,
  lightCall,
  type MachineCall,
  reduceCall,
  riskClassifierCall,
  runMachine,
  trimText,
  validateAdjust,
  validateLight,
  validateReduce,
  WIRE_SCHEMAS,
} from "../src/index.js";
import { allowAll, analysis, brain, ScriptedRunner, spec, task } from "./fixtures.js";

/** Milestone 8 work package 3 in the machines: format limits, light, adjust, builder. */

const MAP = "Tracked files: 3\n\nFolders (files):\n- src/ 2";
const brainExists = async (_layer: BrainLayer, _path: string) => false;

const systemOf = (c: { systemPrompt: { kind: string } }) => {
  const sp = c.systemPrompt as
    | { kind: "custom"; text: string }
    | { kind: "coding_agent"; append: string };
  return sp.kind === "custom" ? sp.text : sp.append;
};

describe("format limits (milestone 8 item 21)", () => {
  it("trims text at a word boundary with an ellipsis", () => {
    expect(trimText("short", 10)).toBe("short");
    expect(trimText("alpha beta gamma delta", 15)).toBe("alpha beta...");
    expect(trimText("one two three four five", 15)).toBe("one two thre...");
    expect(trimText("abcdefghijklmnop", 10)).toBe("abcdefg...");
    expect(trimText("abcdef", 2)).toBe("ab");
  });

  it("cuts lists before trimming items and reports the concrete fields", () => {
    const input = {
      summary: "x".repeat(50),
      steps: [{ title: "a".repeat(30) }, { title: "ok" }, { title: "b".repeat(30) }],
      notes: ["n".repeat(20), "fine"],
    };
    const result = applyFormatLimits(input, [
      { path: "summary", maxChars: 20 },
      { path: "steps", maxItems: 2 },
      { path: "steps[].title", maxChars: 10 },
      { path: "notes[]", maxChars: 10 },
    ]);
    expect(result.trimmed).toEqual([
      { field: "steps", originalLength: 3, limit: 2 },
      { field: "summary", originalLength: 50, limit: 20 },
      { field: "steps.0.title", originalLength: 30, limit: 10 },
      { field: "notes.0", originalLength: 20, limit: 10 },
    ]);
    const value = result.value as typeof input;
    expect(value.steps).toHaveLength(2);
    expect(value.summary.length).toBeLessThanOrEqual(20);
    // The input is not changed.
    expect(input.steps).toHaveLength(3);
  });

  it("leaves a non-object answer alone", () => {
    expect(applyFormatLimits("x", [{ path: "a", maxChars: 1 }])).toEqual({
      value: "x",
      trimmed: [],
    });
  });

  it("trims before the schema check in runMachine, and reports it", async () => {
    const Out = z.strictObject({ title: z.string().max(10) });
    const runner = new ScriptedRunner([{ structuredOutput: { title: "a long title over ten" } }]);
    const call: MachineCall<z.infer<typeof Out>> = {
      machine: "supervisor",
      mode: "analyze",
      step: "analyze",
      round: 1,
      systemPrompt: { kind: "custom", text: "system" },
      prompt: "p",
      promptVersion: "abcdef123456",
      cwd: "/ws",
      tools: [],
      guard: allowAll,
      wireSchema: Out,
      schema: Out,
      limits: [{ path: "title", maxChars: 10 }],
    };
    const result = await runMachine(
      { runner, config: factoryConfig, task, remainingBudgetUsd: 5 },
      call,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.title.length).toBeLessThanOrEqual(10);
    expect(result.trimmed).toEqual([{ field: "title", originalLength: 21, limit: 10 }]);
    expect(runner.requests).toHaveLength(1);
  });

  it("trims too many and too long risk reasons instead of retrying", async () => {
    const fixture = riskFixture("sql-in-component");
    const call = riskClassifierCall({
      task,
      spec,
      round: 1,
      files: fixture.input.files,
      patch: fixture.patch,
      maxPatchChars: 100_000,
      criticalGlobs: [],
      brain,
      cwd: "/ws",
      guard: guardFor(riskClassifierPolicy()),
    });
    const runner = FakeAgentRunner.fromScript({
      riskClassifier: [{ level: "low", reasons: [...Array(10).fill("src/a.ts"), "x"] }],
    });
    const long = FakeAgentRunner.fromScript({
      riskClassifier: [{ level: "low", reasons: [`src/a.ts ${"y".repeat(400)}`] }],
    });
    const ctx = (r: FakeAgentRunner) => ({
      runner: r,
      config: factoryConfig,
      task,
      remainingBudgetUsd: 5,
    });
    const many = await runMachine(ctx(runner), call);
    expect(many.ok).toBe(true);
    if (many.ok) expect(many.output.reasons).toHaveLength(8);
    expect(runner.requests).toHaveLength(1);
    const cut = await runMachine(ctx(long), call);
    expect(cut.ok).toBe(true);
    if (cut.ok) expect(cut.output.reasons[0]?.length).toBeLessThanOrEqual(300);
  });
});

const adjust = (over: Partial<SupervisorAdjustOutput> = {}): SupervisorAdjustOutput => ({
  needsFullReplan: false,
  reason: "The list shows the date.",
  newIncrements: [],
  newCriteria: [],
  editedIncrements: [],
  affectedFiles: ["src/orders.ts"],
  captures: [],
  ...over,
});

describe("supervisor adjust mode (milestone 8 item 20)", () => {
  const call = (over: Partial<Parameters<typeof adjustCall>[0]> = {}) =>
    adjustCall({
      task,
      spec,
      planVersion: 1,
      builtCount: 1,
      feedback: "Orders need a delivery date",
      brain,
      cwd: "/ws",
      factoryBrainDir: "/brain",
      guard: allowAll,
      tools: ["Read", "Glob", "Grep"],
      validate: () => [],
      ...over,
    });

  it("is a supervisor call in the plan step with its own wire schema", () => {
    const c = call();
    expect(c).toMatchObject({ machine: "supervisor", mode: "adjust", step: "plan" });
    expect(c.wireSchema).toBe(WIRE_SCHEMAS.supervisorAdjust);
    expect(c.prompt).toContain("Orders need a delivery date");
    expect(c.prompt).toContain("plan version 1");
    expect(systemOf(c)).toContain("at most 2 new increments");
    expect(systemOf(c)).toContain("needsFullReplan");
  });

  it("takes the project map when there is one", () => {
    expect(call().prompt).not.toContain("<project_map>");
    expect(call({ projectMap: MAP }).prompt).toContain("<project_map>");
  });

  it("checks an adjust against the plan and the built increments", () => {
    const opts = { spec, builtCount: 1 };
    expect(validateAdjust(adjust(), opts)).toEqual([]);
    expect(
      validateAdjust(
        adjust({
          editedIncrements: [{ id: "I1", title: "x", description: "x", criteria: ["AC1"] }],
        }),
        opts,
      ),
    ).toContain("increment I1 is built; it cannot be edited");
    // A full replan answer is not checked further.
    expect(
      validateAdjust(
        adjust({
          needsFullReplan: true,
          editedIncrements: [{ id: "I1", title: "x", description: "x", criteria: ["AC1"] }],
        }),
        opts,
      ),
    ).toEqual([]);
  });
});

describe("supervisor light mode (milestone 8 item 18)", () => {
  const call = (over: Partial<Parameters<typeof lightCall>[0]> = {}) =>
    lightCall({
      task,
      brain,
      cwd: "/ws",
      factoryBrainDir: "/brain",
      guard: allowAll,
      tools: ["Read", "Glob", "Grep"],
      validate: () => [],
      ...over,
    });

  it("is one supervisor call for the analysis and the plan", () => {
    const c = call({ projectMap: MAP });
    expect(c).toMatchObject({ machine: "supervisor", mode: "light", step: "plan", round: 1 });
    expect(c.wireSchema).toBe(WIRE_SCHEMAS.supervisorLight);
    expect(c.prompt).toContain("<project_map>");
    expect(call().prompt).toContain("There is no project map");
  });

  it("takes the earlier rounds and their answers after the requester answered light questions", () => {
    const first = call();
    expect(first.prompt).toContain("Number questions from Q1.");
    expect(first.prompt).not.toContain("<earlier_rounds>");
    const c = call({
      round: 2,
      history: [
        {
          round: 1,
          output: analysis(),
          answers: [{ id: "Q1", selection: ["a"], answered_by: "operator" }],
          unanswered: [],
        },
      ],
    });
    expect(c.round).toBe(2);
    expect(c.prompt).toContain("This is analysis round 2.");
    expect(c.prompt).toContain("<earlier_rounds>");
    expect(systemOf(c)).toContain("their answers bind");
    expect(systemOf(c)).toContain("set nothingToChange");
    expect(systemOf(c)).toContain("no_work_options");
  });

  it("validates both halves and names the half of each error", async () => {
    const plan = { ...spec, increments: [], language: "en" as const };
    const { schemaVersion: _s, taskId: _t, ...planOutput } = plan;
    const result = await validateLight(
      { analysis: analysis(), plan: planOutput as never },
      { round: 1, history: [], brainExists },
    );
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.every((e) => e.startsWith("plan: "))).toBe(true);
  });
});

describe("supervisor reduce mode (decision 0030)", () => {
  const call = (over: Partial<Parameters<typeof reduceCall>[0]> = {}) =>
    reduceCall({
      task,
      spec,
      planVersion: 2,
      builtCount: 1,
      text: "Leave the export out",
      brain,
      cwd: "/ws",
      factoryBrainDir: "/brain",
      guard: allowAll,
      tools: ["Read", "Glob", "Grep"],
      validate: () => [],
      ...over,
    });

  it("is one bounded supervisor call with the plan, the built increments, and the Operator's words", () => {
    const c = call({ projectMap: MAP });
    expect(c).toMatchObject({ machine: "supervisor", mode: "reduce", step: "plan" });
    expect(c.wireSchema).toBe(WIRE_SCHEMAS.supervisorReduce);
    expect(c.prompt).toContain("Reduce the approved plan of task T-0001 (plan version 2).");
    expect(c.prompt).toContain("return them first and unchanged: I1");
    expect(c.prompt).toContain("<operator_request>\nLeave the export out\n</operator_request>");
    expect(c.prompt).toContain("<project_map>");
    expect(systemOf(c)).toContain("Never add anything");
  });

  it("checks the rules in code and the leak filter over client-facing texts", () => {
    const base = {
      reason: "x",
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
      captures: [],
    };
    expect(validateReduce(base, { spec, builtCount: 1 })).toContain(
      "nothing was dropped or shrunk; the reduced plan must leave something out",
    );
    const leaky = { ...base, outOfScope: [...base.outOfScope, "See brain/decisions/0004-x.md"] };
    expect(
      validateReduce(leaky, { spec, builtCount: 1 }).some((e) => e.includes("outOfScope")),
    ).toBe(true);
  });
});

describe("builder process rule (milestone 8 item 22)", () => {
  it("tells the builder to stop servers and asks the engine to stop leftover processes", () => {
    const call = builderCall({
      task,
      spec,
      unit: { kind: "increment", index: 0 },
      attempt: 1,
      verifyCommands: { lint: "pnpm run lint", types: "pnpm exec tsc --noEmit", test: "pnpm test" },
      projectMap: MAP,
      cwd: "/ws",
      guard: allowAll,
      tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
    });
    expect(systemOf(call)).toContain("Never leave a server or any other process running");
    expect(call.stopProcessesOnEnd).toBe(true);
    expect(call.prompt).toContain("<project_map>");
  });
});
