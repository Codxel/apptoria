import type { Tokens } from "./audit.js";
import type { Machine } from "./config.js";
import type { FailureCause } from "./failure.js";

export type Fallback = {
  from: string;
  to: string;
  reason: "refusal" | "unavailable";
  category?: string;
};

/** A tool call an agent wants to make, as the guard sees it. */
export type ToolCall = { tool: string; input: unknown; cwd: string; agentId?: string };

export type GuardDecision =
  | { decision: "allow" }
  | { decision: "deny"; ruleId: string; reason: string };

/** Runs before every tool call. Must fail closed: an error means deny. */
export type ToolGuard = (call: ToolCall) => GuardDecision | Promise<GuardDecision>;

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

export type AgentSystemPrompt =
  | { kind: "custom"; text: string }
  /** The coding agent preset plus appended instructions. */
  | { kind: "coding_agent"; append: string };

export type AgentRunRequest = {
  machine: Machine;
  mode?: string;
  tenantId: string;
  projectId: string;
  taskId: string;
  /** Provider whose engine runs this request; the engine catalog routes by it. */
  provider: string;
  model: string;
  /** Set only when the configured fallback has the same provider (the engine falls back on its own). */
  fallbackModel?: string;
  effort?: Effort;
  /** Already the minimum of the machine cap and what is left of the task budget. */
  maxBudgetUsd: number;
  maxTurns?: number;
  systemPrompt: AgentSystemPrompt;
  prompt: string;
  cwd: string;
  additionalDirectories?: string[];
  /** The only built-in tools that exist for this run. */
  tools: string[];
  guard: ToolGuard;
  /** JSON Schema for the structured output. */
  outputSchema: Record<string, unknown>;
  /** Extra environment for the agent process (for example a git identity). */
  env?: Record<string, string>;
  /** Transcript sink, one JSON line per message. */
  onMessage?: (line: string) => void;
  signal?: AbortSignal;
};

export type AgentOutcome =
  | "success"
  | "refusal"
  | "budget_exceeded"
  | "max_turns"
  | "invalid_output"
  | "error";

export type AgentRunResult = {
  outcome: AgentOutcome;
  /** Present on success. Not yet validated: the caller parses it with zod. */
  structuredOutput?: unknown;
  text?: string;
  costUsd: number;
  tokens: Tokens;
  requestedModel: string;
  modelsUsed: string[];
  fallback?: Fallback;
  durationMs: number;
  numTurns: number;
  deniedToolCalls: { tool: string; ruleId: string; reason: string }[];
  errors: string[];
  /** Set by the adapter whenever `outcome !== "success"`; `runMachine` decides retries from it. */
  cause?: FailureCause;
};

/**
 * Runs one agent step. Provider-independent (decision 0016): each provider is one adapter.
 * Phase 1 has one, the Claude Agent SDK on the Operator's machine.
 */
export interface AgentRunner {
  run(request: AgentRunRequest): Promise<AgentRunResult>;
}
