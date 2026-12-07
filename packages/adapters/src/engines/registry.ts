import type {
  AgentEngine,
  AgentRunRequest,
  AgentRunResult,
  EngineCatalog,
  EngineDescriptor,
} from "@apptoria/core";

export type EngineRegistryOptions = {
  /** Runs every request regardless of its provider (`APPTORIA_AGENT_RUNNER`). */
  override?: AgentEngine;
};

/** Routes each request to the engine of `request.provider` (decision 0016). */
export class EngineRegistry implements EngineCatalog {
  private readonly engines = new Map<string, AgentEngine>();
  private readonly override: AgentEngine | undefined;

  constructor(engines: AgentEngine[], options: EngineRegistryOptions = {}) {
    for (const engine of engines) {
      const provider = engine.descriptor.provider;
      if (this.engines.has(provider)) {
        throw new Error(`Two engines are registered for provider "${provider}"`);
      }
      this.engines.set(provider, engine);
    }
    this.override = options.override;
  }

  run(request: AgentRunRequest): Promise<AgentRunResult> {
    const engine = this.override ?? this.engines.get(request.provider);
    if (!engine) {
      return Promise.reject(
        new Error(`No engine is registered for provider "${request.provider}"`),
      );
    }
    return engine.run(request);
  }

  /** With an override, its descriptor answers for every provider. */
  describe(provider: string): EngineDescriptor | undefined {
    if (this.override) return this.override.descriptor;
    return this.engines.get(provider)?.descriptor;
  }

  providers(): string[] {
    return [...this.engines.keys()];
  }
}
