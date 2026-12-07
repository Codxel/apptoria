import type { AgentRunner } from "./agent.js";
import type { FactoryConfig, Machine } from "./config.js";
import { MACHINES } from "./config.js";

/**
 * Engine capabilities and machine requirements (decision 0016). Each engine declares what it can
 * do; each machine declares what it needs. A configuration that assigns a machine to an engine
 * without a required capability is refused at startup, never run degraded.
 */
export const ENGINE_CAPABILITIES = [
  "fileEdit",
  "shell",
  "subagents",
  "toolHooks",
  "permissions",
  "structuredOutput",
  "mcpTools",
] as const;
export type EngineCapability = (typeof ENGINE_CAPABILITIES)[number];
export type EngineCapabilities = Readonly<Record<EngineCapability, boolean>>;

export const ALL_CAPABILITIES: EngineCapabilities = Object.freeze(
  Object.fromEntries(ENGINE_CAPABILITIES.map((c) => [c, true])) as Record<
    EngineCapability,
    boolean
  >,
);

export const MACHINE_REQUIREMENTS: Readonly<Record<Machine, readonly EngineCapability[]>> = {
  normalizer: ["structuredOutput"],
  supervisor: ["structuredOutput", "toolHooks", "permissions", "mcpTools"],
  builder: ["structuredOutput", "toolHooks", "permissions", "mcpTools", "fileEdit", "shell"],
  securityReviewer: ["structuredOutput", "toolHooks", "permissions", "mcpTools"],
  uxReviewer: ["structuredOutput", "toolHooks", "permissions", "mcpTools"],
  uiReviewer: ["structuredOutput", "toolHooks", "permissions", "mcpTools"],
  codeReviewer: ["structuredOutput", "toolHooks", "permissions", "mcpTools"],
  approver: ["structuredOutput", "toolHooks", "mcpTools"],
  previewNote: ["structuredOutput"],
  riskClassifier: ["structuredOutput"],
  // Milestone 5 design 3.6: the writer edits no file; it reads the brain through its tools.
  brainWriter: ["structuredOutput", "toolHooks", "mcpTools"],
};

export type EngineDescriptor = {
  provider: string;
  capabilities: EngineCapabilities;
  /** Variable holding this provider's key. Absent for engines that need none. */
  keyVariable?: string;
  /** Shape check only; the value is never printed. */
  keyLooksValid?(key: string): boolean;
  /** Problems with a model id or providerOptions for this engine. Empty when fine. */
  validate(ref: {
    machine: Machine;
    model: string;
    providerOptions?: Record<string, unknown>;
  }): string[];
};

/** One provider's adapter: an `AgentRunner` that declares what it can do. */
export interface AgentEngine extends AgentRunner {
  readonly descriptor: EngineDescriptor;
}

/** What the orchestrator runs agents through: routes each request by `request.provider`. */
export interface EngineCatalog extends AgentRunner {
  describe(provider: string): EngineDescriptor | undefined;
  providers(): string[];
}

/** Thrown at startup when the config assigns a machine to an engine that cannot run it. */
export class EngineConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`The factory config cannot run on the registered engines:\n- ${problems.join("\n- ")}`);
    this.name = "EngineConfigError";
  }
}

/** One line per problem: unknown provider, missing capability, rejected model or option. */
export function checkEngineAssignments(
  config: FactoryConfig,
  catalog: Pick<EngineCatalog, "describe" | "providers">,
): string[] {
  const problems: string[] = [];
  for (const machine of MACHINES) {
    const m = config.machines[machine];
    const refs: { label: string; provider: string; model: string }[] = [
      { label: machine, provider: m.provider, model: m.model },
    ];
    if (m.fallback) {
      refs.push({
        label: `${machine} fallback`,
        provider: m.fallback.provider,
        model: m.fallback.model,
      });
    }
    for (const ref of refs) {
      const descriptor = catalog.describe(ref.provider);
      if (!descriptor) {
        const known = catalog.providers();
        problems.push(
          `${ref.label}: no engine is registered for provider "${ref.provider}" (registered: ${known.length > 0 ? known.join(", ") : "none"})`,
        );
        continue;
      }
      const missing = MACHINE_REQUIREMENTS[machine].filter((c) => !descriptor.capabilities[c]);
      if (missing.length > 0) {
        problems.push(
          `${ref.label}: the ${ref.provider} engine lacks ${missing.join(", ")}, which ${machine} requires`,
        );
      }
      const options = ref.label === machine ? m.providerOptions : undefined;
      for (const problem of descriptor.validate({
        machine,
        model: ref.model,
        ...(options !== undefined ? { providerOptions: options } : {}),
      })) {
        problems.push(`${ref.label}: ${problem}`);
      }
    }
  }
  return problems;
}
