/**
 * Pure cause classification for a failed Claude Code run (design 5.2). The first matching row
 * wins. Other engines classify in their own adapter; `runMachine` only reads `result.cause`.
 */
import { type AgentRunResult, ENGINE_PERMISSION_RULE, type FailureCause } from "@apptoria/core";
import { STRUCTURED_OUTPUT_TOOL } from "./descriptor.js";

export type ClassifyInput = Pick<
  AgentRunResult,
  "outcome" | "deniedToolCalls" | "errors" | "numTurns" | "costUsd"
>;

const ENGINE_CONFIG = /not a valid JSON Schema|unknown option|exited with code/i;
const AUTH =
  /\b401\b|authentication_error|invalid x-api-key|invalid api key|api key is (?:missing|not set)|ANTHROPIC_API_KEY is not set/i;
const BILLING = /credit balance|billing|spend limit|quota/i;
const TRANSIENT =
  /\b429\b|rate.?limit|overloaded|\b529\b|(?:status|error|http|api error)\D{0,12}5\d\d\b|ECONNRESET|ETIMEDOUT|ENOTFOUND|fetch failed|socket hang up/i;

export function classifyFailure(input: ClassifyInput): FailureCause {
  if (
    input.deniedToolCalls.some(
      (d) => d.ruleId === ENGINE_PERMISSION_RULE || d.tool === STRUCTURED_OUTPUT_TOOL,
    )
  ) {
    return "tool_refused";
  }
  const text = input.errors.join("\n");
  if (input.numTurns === 0 && input.costUsd === 0 && ENGINE_CONFIG.test(text)) {
    return "engine_config";
  }
  if (AUTH.test(text)) return "auth";
  if (BILLING.test(text)) return "billing";
  if (TRANSIENT.test(text)) return "transient";
  if (input.outcome === "invalid_output") return "model_output";
  return "unknown";
}
