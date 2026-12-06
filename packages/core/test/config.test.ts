import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import { FactoryConfigSchema, MACHINES } from "../src/config.js";

describe("factory.config.ts", () => {
  it("is valid and configures every machine", () => {
    const config = FactoryConfigSchema.parse(factoryConfig);
    expect(Object.keys(config.machines).sort()).toEqual([...MACHINES].sort());
  });

  it("runs the Product Supervisor on Fable 5.2 with an Opus 5.5 fallback", () => {
    expect(factoryConfig.machines.supervisor.model).toBe("claude-fable-5-2");
    expect(factoryConfig.machines.supervisor.fallbackModel).toBe("claude-opus-5-5");
  });

  it("uses a different model for the code reviewer than for the builder", () => {
    expect(factoryConfig.machines.codeReviewer.model).not.toBe(
      factoryConfig.machines.builder.model,
    );
  });

  it("rejects a config missing a machine", () => {
    const { brainWriter: _ignored, ...machines } = factoryConfig.machines;
    expect(FactoryConfigSchema.safeParse({ ...factoryConfig, machines }).success).toBe(false);
  });
});
