import type { HookInput, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ToolGuard } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import {
  type DeniedToolCall,
  makePreToolUseHook,
  mapSdkMessages,
  tokensFromModelUsage,
} from "../src/claude/map-result.js";

const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;

const usage = (
  input: number,
  output: number,
  cacheRead: number,
  cacheCreation: number,
  cost: number,
) => ({
  inputTokens: input,
  outputTokens: output,
  cacheReadInputTokens: cacheRead,
  cacheCreationInputTokens: cacheCreation,
  webSearchRequests: 0,
  costUSD: cost,
  contextWindow: 200000,
  maxOutputTokens: 32000,
});

function result(fields: Record<string, unknown>): SDKMessage {
  return msg({
    type: "result",
    subtype: "success",
    duration_ms: 1234,
    duration_api_ms: 1000,
    is_error: false,
    num_turns: 3,
    result: "done",
    stop_reason: "end_turn",
    total_cost_usd: 0.42,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: { "claude-opus-5-5": usage(100, 50, 10, 5, 0.42) },
    permission_denials: [],
    uuid: "u-1",
    session_id: "s-1",
    ...fields,
  });
}

const init = msg({ type: "system", subtype: "init", model: "claude-opus-5-5", session_id: "s-1" });
const base = { requestedModel: "claude-opus-5-5", fallbackModel: "claude-sonnet-5" };

describe("mapSdkMessages", () => {
  it("maps success with structured output, tokens, and cost from modelUsage", () => {
    const r = mapSdkMessages([init, result({ structured_output: { ok: 1 } })], base);
    expect(r).toEqual({
      outcome: "success",
      structuredOutput: { ok: 1 },
      text: "done",
      costUsd: 0.42,
      tokens: { input: 100, output: 50, cacheRead: 10, cacheCreation: 5 },
      requestedModel: "claude-opus-5-5",
      modelsUsed: ["claude-opus-5-5"],
      durationMs: 1234,
      numTurns: 3,
      deniedToolCalls: [],
      errors: [],
      // Milestone 8 item 34.
      validResultSeen: true,
    });
  });

  it("maps success without structured output to invalid_output", () => {
    expect(mapSdkMessages([result({})], base).outcome).toBe("invalid_output");
  });

  it("maps error_max_budget_usd to budget_exceeded", () => {
    const r = mapSdkMessages(
      [result({ subtype: "error_max_budget_usd", is_error: true, errors: ["budget"] })],
      base,
    );
    expect(r.outcome).toBe("budget_exceeded");
    expect(r.errors).toEqual(["budget"]);
    expect(r.structuredOutput).toBeUndefined();
  });

  it("maps error_max_turns to max_turns", () => {
    const r = mapSdkMessages([result({ subtype: "error_max_turns", errors: [] })], base);
    expect(r.outcome).toBe("max_turns");
  });

  it("maps error_max_structured_output_retries to invalid_output", () => {
    const r = mapSdkMessages(
      [result({ subtype: "error_max_structured_output_retries", errors: ["bad json"] })],
      base,
    );
    expect(r.outcome).toBe("invalid_output");
  });

  it("maps error_during_execution to error with its errors", () => {
    const r = mapSdkMessages(
      [result({ subtype: "error_during_execution", errors: ["boom"] })],
      base,
    );
    expect(r).toMatchObject({ outcome: "error", errors: ["boom"] });
  });

  it("records a refusal fallback and then success", () => {
    const r = mapSdkMessages(
      [
        msg({
          type: "system",
          subtype: "model_refusal_fallback",
          trigger: "refusal",
          direction: "retry",
          original_model: "claude-opus-5-5",
          fallback_model: "claude-sonnet-5",
          request_id: null,
          api_refusal_category: "cyber",
          content: "",
          uuid: "u",
          session_id: "s",
        }),
        result({
          structured_output: { ok: true },
          modelUsage: {
            "claude-opus-5-5": usage(10, 0, 0, 0, 0.1),
            "claude-sonnet-5": usage(20, 30, 0, 0, 0.2),
          },
          total_cost_usd: 0.3,
        }),
      ],
      base,
    );
    expect(r.outcome).toBe("success");
    expect(r.fallback).toEqual({
      from: "claude-opus-5-5",
      to: "claude-sonnet-5",
      reason: "refusal",
      category: "cyber",
    });
    expect(r.modelsUsed).toEqual(["claude-opus-5-5", "claude-sonnet-5"]);
    expect(r.tokens).toEqual({ input: 30, output: 30, cacheRead: 0, cacheCreation: 0 });
    expect(r.costUsd).toBe(0.3);
  });

  it("maps model_refusal_no_fallback to refusal", () => {
    const r = mapSdkMessages(
      [
        msg({
          type: "system",
          subtype: "model_refusal_no_fallback",
          original_model: "claude-opus-5-5",
          request_id: null,
          content: "",
          uuid: "u",
          session_id: "s",
        }),
        result({ is_error: true, stop_reason: "refusal", result: "refused" }),
      ],
      base,
    );
    expect(r.outcome).toBe("refusal");
    expect(r.structuredOutput).toBeUndefined();
  });

  it("maps a success result with is_error to error", () => {
    const r = mapSdkMessages([result({ is_error: true, result: "API error 500" })], base);
    expect(r).toMatchObject({ outcome: "error", errors: ["API error 500"] });
  });

  it("marks the fallback as unavailable when the fallback model ran without a refusal", () => {
    const r = mapSdkMessages(
      [
        result({
          structured_output: {},
          modelUsage: { "claude-sonnet-5": usage(1, 1, 0, 0, 0.01) },
        }),
      ],
      base,
    );
    expect(r.fallback).toEqual({
      from: "claude-opus-5-5",
      to: "claude-sonnet-5",
      reason: "unavailable",
    });
  });

  it("reports an error when no result message arrived", () => {
    const r = mapSdkMessages([init], base);
    expect(r).toMatchObject({ outcome: "error", errors: ["no result message"], costUsd: 0 });
  });

  it("turns permission_denials into engine_permission denials", () => {
    const r = mapSdkMessages(
      [
        result({
          permission_denials: [
            { tool_name: "StructuredOutput", tool_use_id: "t1", tool_input: {} },
            { tool_name: "StructuredOutput", tool_use_id: "t2", tool_input: {} },
          ],
        }),
      ],
      base,
    );
    expect(r.outcome).toBe("invalid_output");
    expect(r.cause).toBe("tool_refused");
    expect(r.deniedToolCalls.map((d) => [d.tool, d.ruleId])).toEqual([
      ["StructuredOutput", "engine_permission"],
      ["StructuredOutput", "engine_permission"],
    ]);
  });

  it("does not add an engine denial for a tool the hook already denied", () => {
    const hook: DeniedToolCall = { tool: "Bash", ruleId: "G7", reason: "git push" };
    const r = mapSdkMessages(
      [
        result({
          structured_output: { ok: 1 },
          permission_denials: [{ tool_name: "Bash", tool_use_id: "t1", tool_input: {} }],
        }),
      ],
      { ...base, deniedToolCalls: [hook] },
    );
    expect(r.outcome).toBe("success");
    expect(r.deniedToolCalls).toEqual([hook]);
    expect(r.cause).toBeUndefined();
  });

  it("sets a cause on every failed outcome and none on success", () => {
    expect(mapSdkMessages([result({ structured_output: { ok: 1 } })], base).cause).toBeUndefined();
    expect(mapSdkMessages([result({})], base).cause).toBe("model_output");
    expect(mapSdkMessages([init], base).cause).toBe("unknown");
    const overloaded = mapSdkMessages(
      [result({ subtype: "error_during_execution", errors: ["API Error: 529 Overloaded"] })],
      base,
    );
    expect(overloaded.cause).toBe("transient");
  });

  it("sums tokens over every model", () => {
    expect(tokensFromModelUsage({ a: usage(1, 2, 3, 4, 0), b: usage(10, 20, 30, 40, 0) })).toEqual({
      input: 11,
      output: 22,
      cacheRead: 33,
      cacheCreation: 44,
    });
  });
});

describe("makePreToolUseHook", () => {
  const input = (fields: Record<string, unknown> = {}) =>
    ({
      hook_event_name: "PreToolUse",
      session_id: "s",
      transcript_path: "/t",
      cwd: "/work",
      tool_name: "Bash",
      tool_input: { command: "git push" },
      tool_use_id: "toolu_1",
      ...fields,
    }) as unknown as HookInput;
  const options = { signal: new AbortController().signal };

  it("returns {} on allow and passes the call to the guard", async () => {
    const seen: unknown[] = [];
    const guard: ToolGuard = (call) => {
      seen.push(call);
      return { decision: "allow" };
    };
    const denials: DeniedToolCall[] = [];
    const out = await makePreToolUseHook(guard, denials)(
      input({ agent_id: "a1" }),
      "toolu_1",
      options,
    );
    expect(out).toEqual({});
    expect(denials).toEqual([]);
    expect(seen).toEqual([
      { tool: "Bash", input: { command: "git push" }, cwd: "/work", agentId: "a1" },
    ]);
  });

  it("forwards the tool server provenance of an MCP call to the guard", async () => {
    const seen: unknown[] = [];
    const hook = makePreToolUseHook((call) => {
      seen.push(call);
      return { decision: "allow" };
    }, []);
    await hook(
      input({
        tool_name: "mcp__brain__brain_search",
        tool_input: { query: "security" },
        mcp_server: { name: "brain", source: "sdk", built_in: true },
      }),
      "toolu_1",
      options,
    );
    expect(seen).toEqual([
      {
        tool: "mcp__brain__brain_search",
        input: { query: "security" },
        cwd: "/work",
        mcpServer: { name: "brain", source: "sdk" },
      },
    ]);
  });

  it("returns the exact deny shape and records the denial", async () => {
    const denials: DeniedToolCall[] = [];
    const hook = makePreToolUseHook(
      () => ({ decision: "deny", ruleId: "B1", reason: "push is not allowed" }),
      denials,
    );
    expect(await hook(input(), "toolu_1", options)).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "B1: push is not allowed",
      },
    });
    // Milestone 8 item 34: the refused input is kept for a later check.
    expect(denials).toEqual([
      {
        tool: "Bash",
        ruleId: "B1",
        reason: "push is not allowed",
        input: { command: "git push" },
      },
    ]);
  });

  it("rethrows guard errors", async () => {
    const hook = makePreToolUseHook(() => {
      throw new Error("evaluator crashed");
    }, []);
    await expect(hook(input(), "toolu_1", options)).rejects.toThrow("evaluator crashed");
  });
});
