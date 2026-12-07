import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import { FactoryConfigSchema, MACHINES, MachineConfigSchema } from "../src/config.js";

describe("factory.config.ts", () => {
  it("is valid and configures every machine", () => {
    const config = FactoryConfigSchema.parse(factoryConfig);
    expect(Object.keys(config.machines).sort()).toEqual([...MACHINES].sort());
  });

  it("runs the Product Supervisor on Fable 5.2 with an Opus 5.5 fallback", () => {
    expect(factoryConfig.machines.supervisor.model).toBe("claude-fable-5-2");
    expect(factoryConfig.machines.supervisor.provider).toBe("anthropic");
    expect(factoryConfig.machines.supervisor.fallback).toEqual({
      provider: "anthropic",
      model: "claude-opus-5-5",
    });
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

  it("requires a provider on every machine", () => {
    const { provider: _p, ...builder } = factoryConfig.machines.builder;
    const machines = { ...factoryConfig.machines, builder };
    expect(FactoryConfigSchema.safeParse({ ...factoryConfig, machines }).success).toBe(false);
  });

  it("rejects the reserved provider name fake, in a machine and in a fallback", () => {
    const fake = { ...factoryConfig.machines.builder, provider: "fake" };
    expect(MachineConfigSchema.safeParse(fake).success).toBe(false);
    const fakeFallback = {
      ...factoryConfig.machines.builder,
      fallback: { provider: "fake", model: "x" },
    };
    expect(MachineConfigSchema.safeParse(fakeFallback).success).toBe(false);
    expect(MachineConfigSchema.safeParse({ ...fake, provider: "Anthropic" }).success).toBe(false);
  });

  it("accepts any model id; the provider's engine checks it", () => {
    const other = { provider: "other-ai", model: "gpt-like-1", maxBudgetUsd: 1 };
    expect(MachineConfigSchema.safeParse(other).success).toBe(true);
    expect(
      MachineConfigSchema.safeParse({ ...other, providerOptions: { region: "eu" } }).success,
    ).toBe(true);
  });

  it("rejects the milestone 1 fallbackModel key", () => {
    const old = { ...factoryConfig.machines.supervisor, fallbackModel: "claude-opus-5-5" };
    expect(MachineConfigSchema.safeParse(old).success).toBe(false);
  });

  it("bounds limits.maxParallelReviews", () => {
    const withLimit = (n: number) => ({
      ...factoryConfig,
      limits: { ...factoryConfig.limits, maxParallelReviews: n },
    });
    expect(FactoryConfigSchema.safeParse(withLimit(2)).success).toBe(true);
    expect(FactoryConfigSchema.safeParse(withLimit(5)).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withLimit(0)).success).toBe(false);
  });

  it("accepts a positive limits.dailyBudgetUsd only", () => {
    const withCap = (n: number) => ({
      ...factoryConfig,
      limits: { ...factoryConfig.limits, dailyBudgetUsd: n },
    });
    expect(FactoryConfigSchema.safeParse(withCap(30)).success).toBe(true);
    expect(FactoryConfigSchema.safeParse(withCap(0)).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withCap(-1)).success).toBe(false);
  });

  it("accepts an optional runner block and rejects unknown keys in it", () => {
    const withRunner = (runner: unknown) => ({ ...factoryConfig, runner });
    expect(
      FactoryConfigSchema.safeParse(
        withRunner({ pollMs: 500, leaseSeconds: 60, maxAbandons: 3, crashRetrySeconds: 1 }),
      ).success,
    ).toBe(true);
    expect(FactoryConfigSchema.safeParse(withRunner({})).success).toBe(true);
    expect(FactoryConfigSchema.safeParse(withRunner({ slots: 2 })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withRunner({ maxAbandons: 0 })).success).toBe(false);
  });

  it("accepts an optional backup block and rejects unknown keys in it", () => {
    const withBackup = (backup: unknown) => ({ ...factoryConfig, backup });
    expect(
      FactoryConfigSchema.safeParse(withBackup({ keep: 7, keepOffMachine: 30, intervalHours: 24 }))
        .success,
    ).toBe(true);
    expect(FactoryConfigSchema.safeParse(withBackup({})).success).toBe(true);
    expect(FactoryConfigSchema.safeParse(withBackup({ keep: 0 })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withBackup({ target: "D:/x" })).success).toBe(false);
  });

  it("accepts an optional risk block and rejects unknown keys and bad values in it (K6)", () => {
    const withRisk = (risk: unknown) => ({ ...factoryConfig, risk });
    expect(
      FactoryConfigSchema.safeParse(
        withRisk({
          autoMerge: false,
          skipModelWhenRulesHigh: true,
          installHook: false,
          maxPatchChars: 50_000,
          mediumLines: 200,
          mediumFiles: 10,
        }),
      ).success,
    ).toBe(true);
    expect(FactoryConfigSchema.safeParse(withRisk({})).success).toBe(true);
    expect(FactoryConfigSchema.safeParse(withRisk({ autoMerg: false })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withRisk({ maxPatchChars: 999 })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withRisk({ mediumLines: 0 })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withRisk({ mediumFiles: 1.5 })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withRisk({ autoMerge: "yes" })).success).toBe(false);
  });

  it("accepts an optional learning block and rejects unknown keys in it (milestone 5 K10)", () => {
    const withLearning = (learning: unknown) => ({ ...factoryConfig, learning });
    expect(
      FactoryConfigSchema.safeParse(
        withLearning({
          enabled: true,
          autoApply: false,
          maxLessonsPerTask: 3,
          maxDecisionsPerTask: 2,
          maxActiveLessons: 60,
          maxPendingEntries: 20,
          maxPatchChars: 30_000,
          decisionIndexLines: 40,
          guidanceLines: 6,
          guidanceChars: 1500,
          guidanceRepeat: 2,
          defectRepeatTasks: 3,
        }),
      ).success,
    ).toBe(true);
    expect(FactoryConfigSchema.safeParse(withLearning({})).success).toBe(true);
    expect(FactoryConfigSchema.safeParse(withLearning({ enable: true })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withLearning({ autoApply: "yes" })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withLearning({ maxPatchChars: 10 })).success).toBe(false);
    expect(FactoryConfigSchema.safeParse(withLearning({ guidanceLines: 1.5 })).success).toBe(false);
  });
});
