import type {
  AgentEngine,
  AgentRunRequest,
  AgentRunResult,
  EngineDescriptor,
} from "@apptoria/core";
import { ALL_CAPABILITIES } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { CLAUDE_ENGINE } from "../src/claude/descriptor.js";
import { EngineRegistry } from "../src/engines/registry.js";
import { FAKE_ENGINE, FakeAgentRunner } from "../src/fake/fake-agent-runner.js";
import { FallthroughRunner } from "../src/fake/fallthrough-runner.js";

function engine(provider: string): AgentEngine & { seen: string[] } {
  const descriptor: EngineDescriptor = {
    provider,
    capabilities: ALL_CAPABILITIES,
    validate: () => [],
  };
  const seen: string[] = [];
  return {
    descriptor,
    seen,
    async run(request: AgentRunRequest): Promise<AgentRunResult> {
      seen.push(request.model);
      return {
        outcome: "success",
        structuredOutput: { by: provider },
        costUsd: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        requestedModel: request.model,
        modelsUsed: [request.model],
        durationMs: 0,
        numTurns: 1,
        deniedToolCalls: [],
        errors: [],
      };
    },
  };
}

function request(provider: string, model = "m-1"): AgentRunRequest {
  return {
    machine: "normalizer",
    tenantId: "local",
    projectId: "demo",
    taskId: "T-0001",
    provider,
    model,
    maxBudgetUsd: 1,
    systemPrompt: { kind: "custom", text: "x" },
    prompt: "p",
    cwd: ".",
    tools: [],
    guard: () => ({ decision: "allow" }),
    outputSchema: { type: "object" },
  };
}

describe("EngineRegistry", () => {
  it("routes each request to the engine of its provider", async () => {
    const a = engine("alpha");
    const b = engine("beta");
    const registry = new EngineRegistry([a, b]);
    expect((await registry.run(request("beta", "b-1"))).structuredOutput).toEqual({ by: "beta" });
    expect((await registry.run(request("alpha", "a-1"))).structuredOutput).toEqual({ by: "alpha" });
    expect(a.seen).toEqual(["a-1"]);
    expect(b.seen).toEqual(["b-1"]);
  });

  it("throws for an unknown provider", async () => {
    const registry = new EngineRegistry([engine("alpha")]);
    await expect(registry.run(request("gamma"))).rejects.toThrow(
      'No engine is registered for provider "gamma"',
    );
  });

  it("lets the override win for every provider, also in describe", async () => {
    const a = engine("alpha");
    const fake = new FakeAgentRunner({ handlers: { normalizer: () => ({ structuredOutput: 1 }) } });
    const registry = new EngineRegistry([a], { override: fake });
    expect((await registry.run(request("alpha"))).structuredOutput).toBe(1);
    expect((await registry.run(request("unknown"))).structuredOutput).toBe(1);
    expect(a.seen).toEqual([]);
    expect(registry.describe("alpha")).toBe(FAKE_ENGINE);
    expect(registry.describe("anything")).toBe(FAKE_ENGINE);
  });

  it("describes registered providers only", () => {
    const registry = new EngineRegistry([engine("alpha"), engine("beta")]);
    expect(registry.providers()).toEqual(["alpha", "beta"]);
    expect(registry.describe("beta")?.provider).toBe("beta");
    expect(registry.describe("gamma")).toBeUndefined();
  });

  it("refuses two engines for one provider", () => {
    expect(() => new EngineRegistry([engine("alpha"), engine("alpha")])).toThrow(/Two engines/);
  });
});

describe("CLAUDE_ENGINE", () => {
  it("is the anthropic provider with every capability and the Console key", () => {
    expect(CLAUDE_ENGINE.provider).toBe("anthropic");
    expect(CLAUDE_ENGINE.capabilities).toEqual(ALL_CAPABILITIES);
    expect(CLAUDE_ENGINE.keyVariable).toBe("ANTHROPIC_API_KEY");
    expect(CLAUDE_ENGINE.keyLooksValid?.("sk-ant-abc")).toBe(true);
    expect(CLAUDE_ENGINE.keyLooksValid?.("sk-proj-abc")).toBe(false);
  });

  it("accepts the configured Claude models", () => {
    for (const model of [
      "claude-opus-5-5",
      "claude-sonnet-5-5",
      "claude-haiku-5-5",
      "claude-fable-5-2",
    ]) {
      expect(CLAUDE_ENGINE.validate({ machine: "builder", model })).toEqual([]);
    }
  });

  it("rejects a non-Claude model id and any providerOptions key", () => {
    expect(CLAUDE_ENGINE.validate({ machine: "builder", model: "gpt-5" })).toHaveLength(1);
    expect(CLAUDE_ENGINE.validate({ machine: "builder", model: "Claude-Opus" })).toHaveLength(1);
    const problems = CLAUDE_ENGINE.validate({
      machine: "builder",
      model: "claude-opus-5-5",
      providerOptions: { thinking: true },
    });
    expect(problems).toEqual(["providerOptions.thinking is not an option of the anthropic engine"]);
    expect(
      CLAUDE_ENGINE.validate({ machine: "builder", model: "claude-opus-5-5", providerOptions: {} }),
    ).toEqual([]);
  });
});

describe("FakeAgentRunner as a catalog", () => {
  it("answers for any provider with every capability and no key", () => {
    const fake = new FakeAgentRunner({ handlers: {} });
    expect(fake.describe("anthropic")).toBe(FAKE_ENGINE);
    expect(fake.describe("other")?.capabilities).toEqual(ALL_CAPABILITIES);
    expect(fake.describe("other")?.keyVariable).toBeUndefined();
    expect(fake.providers()).toEqual(["fake"]);
  });
});

describe("FallthroughRunner", () => {
  it("uses the script while it has steps, then falls through to the real catalog", async () => {
    const real = engine("alpha");
    const registry = new EngineRegistry([real]);
    let left = 1;
    const fake = new FakeAgentRunner({
      handlers: { normalizer: () => ({ structuredOutput: { by: "script" } }) },
    });
    const scripted = {
      hasStep: async () => left > 0,
      run: (r: AgentRunRequest) => {
        left -= 1;
        return fake.run(r);
      },
    };
    const runner = new FallthroughRunner(scripted, registry);
    expect((await runner.run(request("alpha", "a-1"))).structuredOutput).toEqual({ by: "script" });
    expect((await runner.run(request("alpha", "a-2"))).structuredOutput).toEqual({ by: "alpha" });
    expect(real.seen).toEqual(["a-2"]);
    expect(runner.describe("alpha")).toBe(real.descriptor);
    expect(runner.describe("fake")).toBeUndefined();
    expect(runner.providers()).toEqual(["alpha"]);
  });
});
