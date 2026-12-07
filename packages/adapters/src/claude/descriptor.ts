import { ALL_CAPABILITIES, type EngineDescriptor } from "@apptoria/core";

/**
 * The tool Claude Code adds when `outputFormat` is set: the model calls it to hand back the
 * structured answer. It has no side effects (no files, commands, or network), so the guard does
 * not see it; denying it leaves every step without output.
 */
export const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";

const CLAUDE_MODEL = /^claude-[a-z0-9-]+$/;

/** The Claude engine (decision 0016): provider `anthropic`, every capability. */
export const CLAUDE_ENGINE: EngineDescriptor = {
  provider: "anthropic",
  capabilities: ALL_CAPABILITIES,
  keyVariable: "ANTHROPIC_API_KEY",
  // Console keys start with sk-ant-. A shape check only; the value is never printed.
  keyLooksValid: (key) => key.startsWith("sk-ant-"),
  validate({ model, providerOptions }) {
    const problems: string[] = [];
    if (!CLAUDE_MODEL.test(model)) {
      problems.push(`model "${model}" is not a Claude model id (expected claude-<name>)`);
    }
    // No option is defined yet: an unknown key is a problem, never silently ignored.
    for (const key of Object.keys(providerOptions ?? {})) {
      problems.push(`providerOptions.${key} is not an option of the anthropic engine`);
    }
    return problems;
  },
};
