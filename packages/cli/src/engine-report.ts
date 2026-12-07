import {
  checkEngineAssignments,
  type EngineCatalog,
  type EngineDescriptor,
  type FactoryConfig,
  MACHINES,
  type RuntimeEnv,
} from "@apptoria/core";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";

/** Says whether an engine's key is set and where it came from, never its value. */
export function apiKeyLine(descriptor: EngineDescriptor, io: Io): string {
  const variable = descriptor.keyVariable;
  if (variable === undefined) {
    return descriptor.provider === "fake"
      ? "API key: not needed (fake runner)"
      : `API key: not needed (${descriptor.provider} engine)`;
  }
  const key = io.env[variable]?.trim();
  if (!key) return `API key: ${variable} missing (add it to .env in the factory folder)`;
  const source = io.envFromFile?.has(variable) ? ".env file" : "environment";
  // Shape check only. The value itself is never printed.
  if (descriptor.keyLooksValid && !descriptor.keyLooksValid(key)) {
    return `API key: ${variable} found (${source}) but it does not look like a key for provider ${descriptor.provider}; check for a typo, quotes, or a key from another service`;
  }
  return `API key: ${variable} found (${source})`;
}

/** Providers named by the config (machines and fallbacks), in machine order. */
export function providersInUse(config: FactoryConfig): string[] {
  const providers = new Set<string>();
  for (const machine of MACHINES) {
    const m = config.machines[machine];
    providers.add(m.provider);
    if (m.fallback) providers.add(m.fallback.provider);
  }
  return [...providers];
}

/** One key line per provider in use (one line when an override runs every provider). */
export function apiKeyLines(
  providers: string[],
  catalog: Pick<EngineCatalog, "describe">,
  io: Io,
): string[] {
  const lines = new Set<string>();
  for (const provider of providers) {
    const descriptor = catalog.describe(provider);
    if (descriptor) lines.add(apiKeyLine(descriptor, io));
  }
  return [...lines];
}

/** The config and its engine problems, or why the config could not be loaded. Never throws. */
export async function engineReport(
  env: RuntimeEnv,
  catalog: Pick<EngineCatalog, "describe" | "providers">,
): Promise<{ config?: FactoryConfig; lines: string[] }> {
  let config: FactoryConfig;
  try {
    config = await loadFactoryConfig(env.configPath);
  } catch (error) {
    return { lines: [`Config: not checked (${(error as Error).message})`] };
  }
  const problems = checkEngineAssignments(config, catalog);
  return { config, lines: problems.map((p) => `Engine problem: ${p}`) };
}
