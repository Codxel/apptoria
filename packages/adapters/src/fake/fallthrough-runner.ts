import type {
  AgentRunner,
  AgentRunRequest,
  AgentRunResult,
  EngineCatalog,
  EngineDescriptor,
} from "@apptoria/core";

/** A scripted engine that can say whether it still has an unused step for a request. */
export interface ScriptedSteps extends AgentRunner {
  hasStep(request: AgentRunRequest): Promise<boolean>;
}

/**
 * Scripted steps first, the real engines after (design 6.5): a request runs on the script while
 * the script has an unused entry for its key, otherwise on the real catalog. Descriptors come from
 * the real catalog, so the startup check and the key lines still apply. Used only by the
 * planted-flaw smoke (`APPTORIA_AGENT_RUNNER=fake` plus `APPTORIA_FAKE_FALLTHROUGH=1`).
 */
export class FallthroughRunner implements EngineCatalog {
  constructor(
    private readonly scripted: ScriptedSteps,
    private readonly real: EngineCatalog,
  ) {}

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    if (await this.scripted.hasStep(request)) return this.scripted.run(request);
    return this.real.run(request);
  }

  describe(provider: string): EngineDescriptor | undefined {
    return this.real.describe(provider);
  }

  providers(): string[] {
    return this.real.providers();
  }
}
