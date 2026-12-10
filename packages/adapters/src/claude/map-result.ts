/**
 * Pure mapping between Claude Agent SDK messages and the `AgentRunner` port. Only type imports
 * from the SDK, so this module (and its tests) never load the SDK at runtime.
 */
import type {
  HookCallback,
  HookJSONOutput,
  ModelUsage,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type AgentOutcome,
  type AgentRunResult,
  ENGINE_PERMISSION_RULE,
  type Fallback,
  type Tokens,
  type ToolGuard,
} from "@apptoria/core";
import { classifyFailure } from "./classify-failure.js";
import { STRUCTURED_OUTPUT_TOOL } from "./descriptor.js";

export type DeniedToolCall = AgentRunResult["deniedToolCalls"][number];

export { STRUCTURED_OUTPUT_TOOL };

/**
 * PreToolUse hook callback around the factory's guard. Allow returns `{}` (no permission
 * decision, so normal permission evaluation still applies); deny returns the PreToolUse deny
 * shape and records the call in `denials`. A guard error is rethrown, so the hook matcher's
 * `onFailure: "block"` blocks the tool call (fail closed).
 */
export function makePreToolUseHook(guard: ToolGuard, denials: DeniedToolCall[]): HookCallback {
  return async (input): Promise<HookJSONOutput> => {
    if (input.hook_event_name !== "PreToolUse") return {};
    if (input.tool_name === STRUCTURED_OUTPUT_TOOL) return {};
    const decision = await guard({
      tool: input.tool_name,
      input: input.tool_input,
      cwd: input.cwd,
      ...(input.agent_id !== undefined ? { agentId: input.agent_id } : {}),
      ...(input.mcp_server !== undefined
        ? { mcpServer: { name: input.mcp_server.name, source: input.mcp_server.source } }
        : {}),
    });
    if (decision.decision === "allow") return {};
    denials.push({
      tool: input.tool_name,
      ruleId: decision.ruleId,
      reason: decision.reason,
      input: input.tool_input,
    });
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: `${decision.ruleId}: ${decision.reason}`,
      },
    };
  };
}

/** Sums `modelUsage` (all models, subagents included). `usage` is main loop only, so it is not used. */
export function tokensFromModelUsage(modelUsage: Record<string, ModelUsage>): Tokens {
  const tokens: Tokens = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  for (const usage of Object.values(modelUsage)) {
    tokens.input += usage.inputTokens ?? 0;
    tokens.output += usage.outputTokens ?? 0;
    tokens.cacheRead += usage.cacheReadInputTokens ?? 0;
    tokens.cacheCreation += usage.cacheCreationInputTokens ?? 0;
  }
  return tokens;
}

/** Reason recorded for a tool call the engine's permission mode refused (design 5.1). */
export const ENGINE_PERMISSION_REASON =
  "the engine's permission mode refused this tool; the factory did not pre-approve it";

/**
 * Hook denials plus the engine's own `permission_denials`. An engine denial of a tool the hook
 * already denied is the same refusal seen twice, so it is not added again.
 */
export function mergeDenials(
  hookDenials: DeniedToolCall[],
  permissionDenials: readonly { tool_name: string }[] | undefined,
): DeniedToolCall[] {
  const hookTools = new Set(hookDenials.map((d) => d.tool));
  const merged = [...hookDenials];
  for (const denial of permissionDenials ?? []) {
    if (hookTools.has(denial.tool_name)) continue;
    merged.push({
      tool: denial.tool_name,
      ruleId: ENGINE_PERMISSION_RULE,
      reason: ENGINE_PERMISSION_REASON,
    });
  }
  return merged;
}

/**
 * A structurally valid final result (milestone 8 item 22): success, not an error, not a refusal,
 * with a structured output. The schema check itself is `runMachine`'s.
 */
export function isValidFinal(message: SDKResultMessage): boolean {
  return (
    message.subtype === "success" &&
    !message.is_error &&
    message.stop_reason !== "refusal" &&
    message.structured_output !== undefined
  );
}

export type MapperInput = { requestedModel: string; fallbackModel?: string };

/**
 * Accumulates SDK messages for one `query()` and produces the `AgentRunResult`. Feed every
 * message to `handle`, report a thrown error with `fail`, then call `finish`.
 */
export class ClaudeResultMapper {
  private readonly requestedModel: string;
  private readonly fallbackModel: string | undefined;
  private fallback: Fallback | undefined;
  private refused = false;
  private result: SDKResultMessage | undefined;
  private kept = false;
  private lateResults = 0;
  private lateCostUsd = 0;
  private readonly extraErrors: string[] = [];

  constructor(input: MapperInput) {
    this.requestedModel = input.requestedModel;
    this.fallbackModel = input.fallbackModel;
  }

  handle(message: SDKMessage): void {
    if (message.type === "system") {
      if (message.subtype === "model_refusal_fallback") {
        this.fallback = {
          from: message.original_model,
          to: message.fallback_model,
          reason: "refusal",
          ...(message.api_refusal_category ? { category: message.api_refusal_category } : {}),
        };
      } else if (message.subtype === "model_refusal_no_fallback") {
        this.refused = true;
      }
      return;
    }
    if (message.type !== "result") return;
    if (this.kept) {
      // Milestone 8 item 22: the session woke up after its final result (a server the agent left
      // running, for example). The first valid result stands; a later message only adds its cost.
      this.lateResults += 1;
      this.lateCostUsd = Math.max(this.lateCostUsd, message.total_cost_usd ?? 0);
      return;
    }
    this.result = message;
    if (isValidFinal(message) && !this.refused) this.kept = true;
  }

  /** True once a structurally valid final result was seen; later results do not replace it. */
  hasValidResult(): boolean {
    return this.kept;
  }

  /** Results that came after the kept one (recorded in the transcript, not used). */
  lateResultCount(): number {
    return this.lateResults;
  }

  fail(error: string): void {
    // An error after the kept result (the process ended or was stopped) does not undo it.
    if (this.kept) return;
    this.extraErrors.push(error);
  }

  finish(input: { deniedToolCalls: DeniedToolCall[]; elapsedMs?: number }): AgentRunResult {
    const result = this.map(input);
    return result.outcome === "success" ? result : { ...result, cause: classifyFailure(result) };
  }

  private map(input: { deniedToolCalls: DeniedToolCall[]; elapsedMs?: number }): AgentRunResult {
    const r = this.result;
    if (!r) {
      return {
        outcome: "error",
        costUsd: 0,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
        requestedModel: this.requestedModel,
        modelsUsed: [],
        ...(this.fallback ? { fallback: this.fallback } : {}),
        durationMs: input.elapsedMs ?? 0,
        numTurns: 0,
        deniedToolCalls: input.deniedToolCalls,
        errors: this.extraErrors.length > 0 ? [...this.extraErrors] : ["no result message"],
      };
    }

    const denials = mergeDenials(input.deniedToolCalls, r.permission_denials);
    const errors: string[] = [];
    let outcome: AgentOutcome;
    let structuredOutput: unknown;
    let text: string | undefined;
    if (r.subtype === "success") {
      text = r.result;
      if (this.refused || r.stop_reason === "refusal") {
        outcome = "refusal";
      } else if (r.is_error) {
        outcome = "error";
        if (r.result) errors.push(r.result);
      } else if (r.structured_output === undefined) {
        outcome = "invalid_output";
        errors.push("the result has no structured output");
        for (const d of denials) {
          errors.push(`the tool call ${d.tool} was refused (${d.ruleId}: ${d.reason})`);
        }
      } else {
        outcome = "success";
        structuredOutput = r.structured_output;
      }
    } else {
      errors.push(...r.errors);
      switch (r.subtype) {
        case "error_max_budget_usd":
          outcome = "budget_exceeded";
          break;
        case "error_max_turns":
          outcome = "max_turns";
          break;
        case "error_max_structured_output_retries":
          outcome = "invalid_output";
          break;
        default:
          outcome = this.refused || r.stop_reason === "refusal" ? "refusal" : "error";
      }
    }
    errors.push(...this.extraErrors);
    if (this.extraErrors.length > 0 && outcome === "success") outcome = "error";

    const modelUsage = r.modelUsage ?? {};
    const modelsUsed = Object.keys(modelUsage);
    let fallback = this.fallback;
    const fallbackModel = this.fallbackModel;
    if (
      !fallback &&
      fallbackModel &&
      fallbackModel !== this.requestedModel &&
      modelsUsed.some((m) => m === fallbackModel || m.startsWith(`${fallbackModel}[`))
    ) {
      fallback = { from: this.requestedModel, to: fallbackModel, reason: "unavailable" };
    }

    return {
      outcome,
      ...(outcome === "success" ? { structuredOutput } : {}),
      ...(text !== undefined && text.length > 0 ? { text } : {}),
      // `total_cost_usd` is the session total, so a later result's figure includes the kept one.
      costUsd: Math.max(r.total_cost_usd ?? 0, this.lateCostUsd),
      tokens: tokensFromModelUsage(modelUsage),
      requestedModel: this.requestedModel,
      modelsUsed,
      ...(fallback ? { fallback } : {}),
      durationMs: r.duration_ms ?? input.elapsedMs ?? 0,
      numTurns: r.num_turns ?? 0,
      deniedToolCalls: denials,
      ...(this.kept ? { validResultSeen: true } : {}),
      errors,
    };
  }
}

/** Convenience for tests and replays: maps a whole message list at once. */
export function mapSdkMessages(
  messages: SDKMessage[],
  input: MapperInput & { deniedToolCalls?: DeniedToolCall[] },
): AgentRunResult {
  const mapper = new ClaudeResultMapper(input);
  for (const message of messages) mapper.handle(message);
  return mapper.finish({ deniedToolCalls: input.deniedToolCalls ?? [] });
}
