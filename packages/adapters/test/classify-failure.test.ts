import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { ENGINE_PERMISSION_RULE } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { type ClassifyInput, classifyFailure } from "../src/claude/classify-failure.js";
import { ClaudeResultMapper, mapSdkMessages } from "../src/claude/map-result.js";

function input(overrides: Partial<ClassifyInput> = {}): ClassifyInput {
  return {
    outcome: "error",
    deniedToolCalls: [],
    errors: [],
    numTurns: 1,
    costUsd: 0.01,
    ...overrides,
  };
}

const engineDenial = { tool: "Glob", ruleId: ENGINE_PERMISSION_RULE, reason: "refused" };

describe("classifyFailure (design 5.2, first match wins)", () => {
  it("row 1: an engine_permission denial or a denied structured answer is tool_refused", () => {
    expect(classifyFailure(input({ deniedToolCalls: [engineDenial] }))).toBe("tool_refused");
    expect(
      classifyFailure(
        input({
          outcome: "invalid_output",
          deniedToolCalls: [{ tool: "StructuredOutput", ruleId: "G1", reason: "no" }],
        }),
      ),
    ).toBe("tool_refused");
    // Wins over every later row.
    expect(
      classifyFailure(
        input({ deniedToolCalls: [engineDenial], numTurns: 0, costUsd: 0, errors: ["401"] }),
      ),
    ).toBe("tool_refused");
    // A guard denial of an ordinary tool is not a refusal of the step.
    expect(
      classifyFailure(
        input({
          outcome: "invalid_output",
          deniedToolCalls: [{ tool: "Bash", ruleId: "G7", reason: "no" }],
        }),
      ),
    ).toBe("model_output");
  });

  it("row 2: an option or schema error before any turn is engine_config", () => {
    for (const error of [
      "Error: --json-schema is not a valid JSON Schema",
      "error: unknown option '--frobnicate'",
      "Claude Code process exited with code 2",
    ]) {
      expect(classifyFailure(input({ numTurns: 0, costUsd: 0, errors: [error] }))).toBe(
        "engine_config",
      );
    }
    // Once a turn ran or money was spent, the same text is not a configuration problem.
    expect(
      classifyFailure(input({ numTurns: 2, errors: ["Claude Code process exited with code 1"] })),
    ).toBe("unknown");
  });

  it("row 3: auth", () => {
    for (const error of [
      "API Error: 401 Unauthorized",
      '{"type":"authentication_error"}',
      "invalid x-api-key",
      "ANTHROPIC_API_KEY is not set. The Claude agent runner needs it in the environment.",
    ]) {
      expect(classifyFailure(input({ errors: [error] }))).toBe("auth");
    }
  });

  it("row 4: billing", () => {
    for (const error of [
      "Your credit balance is too low",
      "billing problem",
      "monthly spend limit reached",
      "quota exceeded",
    ]) {
      expect(classifyFailure(input({ errors: [error] }))).toBe("billing");
    }
  });

  it("row 5: transient", () => {
    for (const error of [
      "API Error: 429",
      "rate limit exceeded",
      "Overloaded",
      "API Error: 529",
      "API Error: 503 Service Unavailable",
      "read ECONNRESET",
      "connect ETIMEDOUT",
      "getaddrinfo ENOTFOUND api.anthropic.com",
      "TypeError: fetch failed",
      "socket hang up",
    ]) {
      expect(classifyFailure(input({ errors: [error] }))).toBe("transient");
    }
  });

  it("row 6: invalid output without another match is model_output", () => {
    expect(
      classifyFailure(input({ outcome: "invalid_output", errors: ["bad json at 500 tokens"] })),
    ).toBe("model_output");
  });

  it("row 7: anything else is unknown", () => {
    expect(classifyFailure(input({ errors: ["boom"] }))).toBe("unknown");
    expect(classifyFailure(input({ outcome: "max_turns" }))).toBe("unknown");
  });
});

describe("the two real milestone 1 failures", () => {
  it("the --json-schema exit is engine_config", () => {
    const mapper = new ClaudeResultMapper({ requestedModel: "claude-fable-5-2" });
    mapper.fail(
      'Claude Code process exited with code 1. stderr: Error: --json-schema is not a valid JSON Schema: no schema with key or ref "https://json-schema.org/draft/2020-12/schema"',
    );
    const result = mapper.finish({ deniedToolCalls: [] });
    expect(result).toMatchObject({ outcome: "error", cause: "engine_config", numTurns: 0 });
  });

  it("no structured output with a refused StructuredOutput is tool_refused", () => {
    const result = mapSdkMessages(
      [
        {
          type: "result",
          subtype: "success",
          duration_ms: 20_000,
          duration_api_ms: 19_000,
          is_error: false,
          num_turns: 9,
          result: "I have finished the analysis.",
          stop_reason: "end_turn",
          total_cost_usd: 0.64,
          usage: { input_tokens: 1, output_tokens: 1 },
          modelUsage: {},
          permission_denials: [
            { tool_name: "StructuredOutput", tool_use_id: "toolu_1", tool_input: {} },
          ],
          uuid: "u-1",
          session_id: "s-1",
        } as unknown as SDKMessage,
      ],
      { requestedModel: "claude-fable-5-2" },
    );
    expect(result.outcome).toBe("invalid_output");
    expect(result.cause).toBe("tool_refused");
    expect(result.deniedToolCalls).toEqual([
      {
        tool: "StructuredOutput",
        ruleId: ENGINE_PERMISSION_RULE,
        reason:
          "the engine's permission mode refused this tool; the factory did not pre-approve it",
      },
    ]);
    expect(result.errors).toContain("the result has no structured output");
    expect(result.errors.join("\n")).toContain("StructuredOutput was refused (engine_permission");
  });
});
