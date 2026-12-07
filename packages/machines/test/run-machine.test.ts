import { ENGINE_PERMISSION_RULE, StepMetaSchema } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import factoryConfig from "../../../factory.config.js";
import {
  BuilderOutputSchema,
  MAX_RUNS_PER_STEP,
  type MachineCall,
  NormalizerOutputSchema,
  RETRY_HEADING,
  runMachine,
  SupervisorAnalyzeWireSchema,
  SupervisorPlanOutputSchema,
} from "../src/index.js";
import { allowAll, ScriptedRunner, task } from "./fixtures.js";

const OutSchema = z.strictObject({ value: z.string().min(1) });
type Out = z.infer<typeof OutSchema>;

function call(overrides: Partial<MachineCall<Out>> = {}): MachineCall<Out> {
  return {
    machine: "supervisor",
    mode: "analyze",
    step: "analyze",
    round: 1,
    systemPrompt: { kind: "custom", text: "system" },
    prompt: "do the thing",
    promptVersion: "abcdef123456",
    cwd: "/tmp/ws",
    additionalDirectories: ["/tmp/brain"],
    tools: ["Read"],
    guard: allowAll,
    wireSchema: OutSchema,
    schema: OutSchema,
    ...overrides,
  };
}

const fixedNow = () => new Date("2026-12-06T12:00:00.000Z");

function ctx(runner: ScriptedRunner, remainingBudgetUsd = 10) {
  return { runner, config: factoryConfig, task, remainingBudgetUsd, now: fixedNow };
}

describe("runMachine", () => {
  it("builds the request from the factory config", async () => {
    const runner = new ScriptedRunner([{ structuredOutput: { value: "x" } }]);
    const result = await runMachine(ctx(runner), call());
    expect(result.ok).toBe(true);
    const req = runner.requests[0];
    expect(req).toMatchObject({
      machine: "supervisor",
      mode: "analyze",
      tenantId: "local",
      projectId: "shop",
      taskId: "T-0001",
      provider: "anthropic",
      model: "claude-fable-5-2",
      fallbackModel: "claude-opus-5-5",
      effort: "high",
      maxBudgetUsd: 3,
      cwd: "/tmp/ws",
      additionalDirectories: ["/tmp/brain"],
      tools: ["Read"],
      prompt: "do the thing",
    });
    expect(req?.maxTurns).toBeUndefined();
    expect(req?.outputSchema).toMatchObject({ type: "object" });
  });

  it("passes tool servers through to the engine, on retries too", async () => {
    const toolServers = [{ name: "brain", tools: [] }];
    const runner = new ScriptedRunner([
      { structuredOutput: { value: "" } },
      { structuredOutput: { value: "x" } },
    ]);
    const result = await runMachine(ctx(runner), call({ toolServers }));
    expect(result.ok).toBe(true);
    expect(runner.requests.map((r) => r.toolServers)).toEqual([toolServers, toolServers]);
    const plain = new ScriptedRunner([{ structuredOutput: { value: "x" } }]);
    await runMachine(ctx(plain), call());
    expect("toolServers" in (plain.requests[0] ?? {})).toBe(false);
  });

  it("caps the budget at what is left of the task and passes maxTurns", async () => {
    const runner = new ScriptedRunner([{ structuredOutput: { value: "x" } }]);
    await runMachine(ctx(runner, 0.05), call({ machine: "normalizer", step: "normalize" }));
    expect(runner.requests[0]).toMatchObject({
      model: "claude-haiku-5-5",
      effort: "low",
      maxTurns: 3,
      maxBudgetUsd: 0.05,
    });
    expect(runner.requests[0]?.fallbackModel).toBeUndefined();
  });

  it("records a valid StepMeta for a successful attempt", async () => {
    const runner = new ScriptedRunner([{ structuredOutput: { value: "x" }, costUsd: 0.4 }]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: true, output: { value: "x" }, costUsd: 0.4 });
    expect(result.metas).toHaveLength(1);
    const meta = StepMetaSchema.parse(result.metas[0]);
    expect(meta).toMatchObject({
      schemaVersion: 1,
      taskId: "T-0001",
      step: "analyze",
      machine: "supervisor",
      mode: "analyze",
      round: 1,
      attempt: 1,
      provider: "anthropic",
      model: "claude-fable-5-2",
      modelsUsed: ["claude-fable-5-2"],
      promptVersion: "abcdef123456",
      startedAt: "2026-12-06T12:00:00.000Z",
      durationMs: 1234,
      tokens: { input: 100, output: 50, cacheRead: 10, cacheCreation: 5 },
      costUsd: 0.4,
      numTurns: 2,
      result: "success",
      deniedToolCalls: 0,
    });
  });

  it("retries invalid output once with the errors appended, then succeeds with two metas", async () => {
    const runner = new ScriptedRunner([
      { structuredOutput: { value: "" } },
      { structuredOutput: { value: "ok" } },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result.ok).toBe(true);
    expect(result.metas.map((m) => [m.attempt, m.result])).toEqual([
      [1, "invalid_output"],
      [2, "success"],
    ]);
    expect(result.metas[0]?.error).toContain("value");
    expect(runner.requests[1]?.prompt).toContain("do the thing");
    expect(runner.requests[1]?.prompt).toContain(RETRY_HEADING);
    expect(runner.requests[1]?.prompt).toContain("- value:");
    expect(result.costUsd).toBeCloseTo(0.2);
  });

  it("fails after two invalid outputs", async () => {
    const runner = new ScriptedRunner([
      { structuredOutput: { nope: 1 } },
      { outcome: "invalid_output", errors: ["structured output retries exhausted"] },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: false, reason: "invalid_output" });
    expect(result.metas).toHaveLength(2);
    expect(runner.requests).toHaveLength(2);
  });

  it("treats semantic validation errors like invalid output and reports reason validation", async () => {
    const runner = new ScriptedRunner([
      { structuredOutput: { value: "bad" } },
      { structuredOutput: { value: "bad" } },
    ]);
    const result = await runMachine(
      ctx(runner),
      call({ validate: (o) => (o.value === "bad" ? ["value must not be bad", "second"] : []) }),
    );
    expect(result).toMatchObject({
      ok: false,
      reason: "validation",
      errors: ["value must not be bad", "second"],
    });
    expect(result.metas.map((m) => m.result)).toEqual(["invalid_output", "invalid_output"]);
    expect(result.metas[0]?.error).toBe("value must not be bad; second");
    expect(runner.requests[1]?.prompt).toContain("- value must not be bad");
  });

  it("reruns a refusal once on the fallback model and records the fallback", async () => {
    const runner = new ScriptedRunner([
      { outcome: "refusal", errors: ["refused"] },
      { structuredOutput: { value: "ok" }, modelsUsed: ["claude-opus-5-5"] },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result.ok).toBe(true);
    expect(runner.requests[1]?.model).toBe("claude-opus-5-5");
    expect(runner.requests[1]?.fallbackModel).toBeUndefined();
    expect(result.metas.map((m) => m.result)).toEqual(["refusal", "success"]);
    expect(result.metas[1]).toMatchObject({
      attempt: 2,
      model: "claude-opus-5-5",
      fallback: { from: "claude-fable-5-2", to: "claude-opus-5-5", reason: "refusal" },
    });
  });

  it("reruns a refusal on a fallback of another provider without fallbackModel", async () => {
    const config = {
      ...factoryConfig,
      machines: {
        ...factoryConfig.machines,
        supervisor: {
          ...factoryConfig.machines.supervisor,
          fallback: { provider: "other-ai", model: "other-large" },
        },
      },
    };
    const runner = new ScriptedRunner([
      { outcome: "refusal", errors: ["refused"] },
      { structuredOutput: { value: "ok" } },
    ]);
    const result = await runMachine({ ...ctx(runner), config }, call());
    expect(result.ok).toBe(true);
    expect(runner.requests[0]).toMatchObject({ provider: "anthropic", model: "claude-fable-5-2" });
    expect(runner.requests[0]?.fallbackModel).toBeUndefined();
    expect(runner.requests[1]).toMatchObject({ provider: "other-ai", model: "other-large" });
    expect(runner.requests[1]?.fallbackModel).toBeUndefined();
    expect(result.metas.map((m) => m.provider)).toEqual(["anthropic", "other-ai"]);
    expect(result.metas[1]?.fallback).toEqual({
      from: "claude-fable-5-2",
      to: "other-large",
      reason: "refusal",
    });
  });

  it("does not count the refusal rerun against the two invalid output attempts", async () => {
    const runner = new ScriptedRunner([
      { outcome: "refusal" },
      { structuredOutput: { value: "" } },
      { structuredOutput: { value: "ok" } },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result.ok).toBe(true);
    expect(result.metas).toHaveLength(3);
  });

  it("fails on a second refusal", async () => {
    const runner = new ScriptedRunner([{ outcome: "refusal" }, { outcome: "refusal" }]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: false, reason: "refusal" });
    expect(runner.requests).toHaveLength(2);
  });

  it("does not rerun a refusal when the machine has no fallback model", async () => {
    const runner = new ScriptedRunner([{ outcome: "refusal" }]);
    const result = await runMachine(ctx(runner), call({ machine: "builder", step: "build" }));
    expect(result).toMatchObject({ ok: false, reason: "refusal" });
    expect(runner.requests).toHaveLength(1);
  });

  it("maps a budget outcome to budget_exceeded without retrying", async () => {
    const runner = new ScriptedRunner([{ outcome: "budget_exceeded", costUsd: 3 }]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: false, reason: "budget_exceeded", costUsd: 3 });
    expect(result.metas[0]?.result).toBe("budget_exceeded");
    expect(runner.requests).toHaveLength(1);
  });

  it("does not retry max_turns", async () => {
    const runner = new ScriptedRunner([{ outcome: "max_turns" }]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: false, reason: "max_turns" });
    expect(runner.requests).toHaveLength(1);
  });

  it("retries a runner error once", async () => {
    const runner = new ScriptedRunner([
      { outcome: "error", errors: ["boom"] },
      { structuredOutput: { value: "ok" } },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result.ok).toBe(true);
    expect(result.metas.map((m) => m.result)).toEqual(["error", "success"]);

    const failing = new ScriptedRunner([{ outcome: "error" }, { outcome: "error" }]);
    expect(await runMachine(ctx(failing), call())).toMatchObject({ ok: false, reason: "error" });
    expect(failing.requests).toHaveLength(2);
  });

  it("recomputes the cap from what the call already spent", async () => {
    const runner = new ScriptedRunner([
      { structuredOutput: { value: "" }, costUsd: 0.5 },
      { structuredOutput: { value: "ok" } },
    ]);
    await runMachine(ctx(runner, 1), call());
    expect(runner.requests[0]?.maxBudgetUsd).toBe(1);
    expect(runner.requests[1]?.maxBudgetUsd).toBeCloseTo(0.5);
  });

  it("returns budget_exceeded without calling the runner when the budget is gone", async () => {
    const runner = new ScriptedRunner([]);
    const result = await runMachine(ctx(runner, 0.005), call());
    expect(result).toMatchObject({ ok: false, reason: "budget_exceeded", metas: [], costUsd: 0 });
    expect(runner.requests).toHaveLength(0);
  });

  it("stops retrying when the first attempt used up the budget", async () => {
    const runner = new ScriptedRunner([{ structuredOutput: { value: "" }, costUsd: 0.995 }]);
    const result = await runMachine(ctx(runner, 1), call());
    expect(result).toMatchObject({ ok: false, reason: "budget_exceeded" });
    expect(result.metas).toHaveLength(1);
  });
});

describe("runMachine retry rule (milestone 2 design 5.3)", () => {
  const refused = {
    tool: "StructuredOutput",
    ruleId: ENGINE_PERMISSION_RULE,
    reason: "the engine's permission mode refused this tool",
  };

  it("retries model_output once with the errors as feedback", async () => {
    const runner = new ScriptedRunner([
      { outcome: "invalid_output", cause: "model_output", errors: ["bad shape"] },
      { structuredOutput: { value: "ok" } },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result.ok).toBe(true);
    expect(runner.requests[1]?.prompt).toContain("- bad shape");
    expect(result.metas[0]?.cause).toBe("model_output");
    expect(result.metas[1]?.cause).toBeUndefined();
  });

  it("gives failed validation the cause model_output", async () => {
    const runner = new ScriptedRunner([
      { structuredOutput: { value: "" } },
      { structuredOutput: { value: "" } },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: false, reason: "invalid_output", cause: "model_output" });
    expect(runner.requests).toHaveLength(2);
  });

  it.each([
    ["tool_refused", "invalid_output"],
    ["engine_config", "error"],
    ["auth", "error"],
    ["billing", "error"],
    ["tool_refused", "refusal"],
  ] as const)(
    "stops on %s (%s) after one run, with no retry and no fallback",
    async (cause, outcome) => {
      const runner = new ScriptedRunner([
        {
          outcome,
          cause,
          errors: ["x"],
          ...(cause === "tool_refused" ? { deniedToolCalls: [refused] } : {}),
        },
        { structuredOutput: { value: "ok" } },
      ]);
      const result = await runMachine(ctx(runner), call());
      expect(result).toMatchObject({ ok: false, cause });
      expect(runner.requests).toHaveLength(1);
      expect(result.metas).toHaveLength(1);
      expect(result.metas[0]?.cause).toBe(cause);
    },
  );

  it("records the denied tools in the meta", async () => {
    const runner = new ScriptedRunner([
      {
        outcome: "invalid_output",
        cause: "tool_refused",
        deniedToolCalls: [refused, { tool: "Read", ruleId: "G3", reason: "outside" }],
      },
    ]);
    const result = await runMachine(ctx(runner), call());
    const meta = StepMetaSchema.parse(result.metas[0]);
    expect(meta.denied).toEqual([
      { tool: "StructuredOutput", ruleId: ENGINE_PERMISSION_RULE },
      { tool: "Read", ruleId: "G3" },
    ]);
    expect(meta.deniedToolCalls).toBe(2);
  });

  it.each(["transient", "unknown"] as const)(
    "retries an error with cause %s once",
    async (cause) => {
      const runner = new ScriptedRunner([
        { outcome: "error", cause },
        { outcome: "error", cause },
      ]);
      const result = await runMachine(ctx(runner), call());
      expect(result).toMatchObject({ ok: false, reason: "error", cause });
      expect(runner.requests).toHaveLength(2);
    },
  );

  it("treats a runner that throws as unknown and retries once", async () => {
    const runner = new ScriptedRunner([]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: false, reason: "error", cause: "unknown" });
    expect(runner.requests).toHaveLength(2);
  });

  it("reruns a refusal on the fallback when the cause allows it", async () => {
    const runner = new ScriptedRunner([
      { outcome: "refusal", cause: "unknown" },
      { structuredOutput: { value: "ok" } },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result.ok).toBe(true);
    expect(runner.requests).toHaveLength(2);
  });

  it.each(["budget_exceeded", "max_turns"] as const)("stops on %s", async (outcome) => {
    const runner = new ScriptedRunner([{ outcome, cause: "unknown" }]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: false, reason: outcome });
    expect(runner.requests).toHaveLength(1);
  });

  it(`runs the engine at most ${MAX_RUNS_PER_STEP} times per step`, async () => {
    expect(MAX_RUNS_PER_STEP).toBe(3);
    const runner = new ScriptedRunner([
      { outcome: "refusal", cause: "unknown" },
      { outcome: "error", cause: "transient" },
      { outcome: "invalid_output", cause: "model_output" },
      { structuredOutput: { value: "ok" } },
    ]);
    const result = await runMachine(ctx(runner), call());
    expect(result).toMatchObject({ ok: false, reason: "invalid_output" });
    expect(runner.requests).toHaveLength(3);
    expect(result.metas).toHaveLength(3);
  });

  it("runs exactly once in probe mode", async () => {
    for (const first of [
      { outcome: "error", cause: "transient" },
      { outcome: "invalid_output", cause: "model_output" },
      { outcome: "refusal", cause: "unknown" },
    ] as const) {
      const runner = new ScriptedRunner([first, { structuredOutput: { value: "ok" } }]);
      const result = await runMachine({ ...ctx(runner), probe: true }, call());
      expect(result).toMatchObject({ ok: false, cause: first.cause });
      expect(runner.requests).toHaveLength(1);
    }
    const ok = new ScriptedRunner([{ structuredOutput: { value: "ok" } }]);
    expect((await runMachine({ ...ctx(ok), probe: true }, call())).ok).toBe(true);
  });
});

describe("wire schemas", () => {
  it.each([
    ["SupervisorAnalyzeWireSchema", SupervisorAnalyzeWireSchema],
    ["SupervisorPlanOutputSchema", SupervisorPlanOutputSchema],
    ["BuilderOutputSchema", BuilderOutputSchema],
    ["NormalizerOutputSchema", NormalizerOutputSchema],
  ] as const)("%s produces an object JSON Schema", (_name, schema) => {
    const json = z.toJSONSchema(schema) as Record<string, unknown>;
    expect(json.type).toBe("object");
    expect(json.properties).toBeTypeOf("object");
  });
});
