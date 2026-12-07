import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import type { FactoryConfig } from "../src/config.js";
import {
  ALL_CAPABILITIES,
  checkEngineAssignments,
  ENGINE_CAPABILITIES,
  type EngineDescriptor,
  MACHINE_REQUIREMENTS,
} from "../src/engine.js";

function catalog(...descriptors: EngineDescriptor[]) {
  return {
    describe: (provider: string) => descriptors.find((d) => d.provider === provider),
    providers: () => descriptors.map((d) => d.provider),
  };
}

const anthropic: EngineDescriptor = {
  provider: "anthropic",
  capabilities: ALL_CAPABILITIES,
  validate: ({ model }) => (model.startsWith("claude-") ? [] : [`model "${model}" is unknown`]),
};

describe("engine capabilities", () => {
  it("ALL_CAPABILITIES has every capability set", () => {
    expect(Object.keys(ALL_CAPABILITIES).sort()).toEqual([...ENGINE_CAPABILITIES].sort());
    expect(Object.values(ALL_CAPABILITIES).every(Boolean)).toBe(true);
  });

  it("every machine requires structured output, and machines with tools require hooks", () => {
    for (const [machine, needs] of Object.entries(MACHINE_REQUIREMENTS)) {
      expect(needs, machine).toContain("structuredOutput");
      if (needs.includes("fileEdit") || needs.includes("mcpTools")) {
        expect(needs, machine).toContain("toolHooks");
      }
    }
  });
});

describe("checkEngineAssignments", () => {
  it("accepts the shipped config on an engine with every capability", () => {
    expect(checkEngineAssignments(factoryConfig, catalog(anthropic))).toEqual([]);
  });

  it("names an unknown provider and the registered ones", () => {
    const config: FactoryConfig = {
      ...factoryConfig,
      machines: {
        ...factoryConfig.machines,
        normalizer: { ...factoryConfig.machines.normalizer, provider: "other-ai" },
      },
    };
    const problems = checkEngineAssignments(config, catalog(anthropic));
    expect(problems).toEqual([
      'normalizer: no engine is registered for provider "other-ai" (registered: anthropic)',
    ]);
  });

  it("names the machine and the missing capability", () => {
    const noShell: EngineDescriptor = {
      ...anthropic,
      capabilities: { ...ALL_CAPABILITIES, shell: false },
    };
    const problems = checkEngineAssignments(factoryConfig, catalog(noShell));
    expect(problems).toEqual(["builder: the anthropic engine lacks shell, which builder requires"]);
  });

  it("refuses an engine without tool hooks for every machine that uses tools", () => {
    const noHooks: EngineDescriptor = {
      ...anthropic,
      capabilities: { ...ALL_CAPABILITIES, toolHooks: false },
    };
    const problems = checkEngineAssignments(factoryConfig, catalog(noHooks));
    const machines = problems.map((p) => p.split(":")[0]);
    expect(machines).toContain("builder");
    expect(machines).toContain("supervisor");
    expect(machines).toContain("supervisor fallback");
    expect(machines).not.toContain("normalizer");
  });

  it("checks the fallback against the same requirements and its own provider", () => {
    const limited: EngineDescriptor = {
      provider: "limited",
      capabilities: { ...ALL_CAPABILITIES, mcpTools: false },
      validate: () => [],
    };
    const config: FactoryConfig = {
      ...factoryConfig,
      machines: {
        ...factoryConfig.machines,
        supervisor: {
          ...factoryConfig.machines.supervisor,
          fallback: { provider: "limited", model: "l-1" },
        },
      },
    };
    expect(checkEngineAssignments(config, catalog(anthropic, limited))).toEqual([
      "supervisor fallback: the limited engine lacks mcpTools, which supervisor requires",
    ]);
  });

  it("reports a model or option the engine rejects", () => {
    const config: FactoryConfig = {
      ...factoryConfig,
      machines: {
        ...factoryConfig.machines,
        builder: { ...factoryConfig.machines.builder, model: "gpt-x" },
      },
    };
    expect(checkEngineAssignments(config, catalog(anthropic))).toEqual([
      'builder: model "gpt-x" is unknown',
    ]);
  });
});
