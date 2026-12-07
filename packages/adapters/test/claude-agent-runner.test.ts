import type { AgentRunRequest } from "@apptoria/core";
import { describe, expect, it, vi } from "vitest";

const sdkLoaded = vi.hoisted(() => ({ value: false }));

vi.mock("@anthropic-ai/claude-agent-sdk", () => {
  sdkLoaded.value = true;
  return {
    query: () => {
      throw new Error("the SDK must not be called in tests");
    },
  };
});

import {
  buildAgentEnv,
  buildQueryOptions,
  ClaudeAgentRunner,
} from "../src/claude/claude-agent-runner.js";
import { CLAUDE_ENGINE } from "../src/claude/descriptor.js";

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    machine: "builder",
    tenantId: "local",
    projectId: "demo",
    taskId: "T-0001",
    provider: "anthropic",
    model: "claude-opus-5-5",
    maxBudgetUsd: 2,
    systemPrompt: { kind: "coding_agent", append: "Follow the plan." },
    prompt: "Build it",
    cwd: "/work",
    tools: ["Read", "Write", "Bash"],
    guard: () => ({ decision: "allow" }),
    outputSchema: { type: "object" },
    ...overrides,
  };
}

describe("ClaudeAgentRunner", () => {
  it("is the anthropic engine and does not load the SDK to describe itself", () => {
    const runner = new ClaudeAgentRunner();
    expect(runner.descriptor).toBe(CLAUDE_ENGINE);
    expect(sdkLoaded.value).toBe(false);
  });

  it("fails with cause auth and a clear error before loading the SDK when the key is missing", async () => {
    const runner = new ClaudeAgentRunner({ env: { PATH: "/bin", ANTHROPIC_API_KEY: "  " } });
    const result = await runner.run(request());
    expect(result).toMatchObject({ outcome: "error", cause: "auth", costUsd: 0, numTurns: 0 });
    expect(result.errors.join("\n")).toContain("ANTHROPIC_API_KEY");
    expect(result.errors.join("\n")).toContain("APPTORIA_AGENT_RUNNER=fake");
    expect(sdkLoaded.value).toBe(false);
  });

  it("builds the agent env from the allowlist, the key, and request env", () => {
    const env = buildAgentEnv({
      base: { PATH: "/bin", HOME: "/home/x", AWS_SECRET_ACCESS_KEY: "s", ANTHROPIC_BASE_URL: "u" },
      apiKey: "sk-test",
      extra: { GIT_AUTHOR_NAME: "Builder", ANTHROPIC_API_KEY: "override" },
      version: "9.9.9",
    });
    expect(env).toEqual({
      PATH: "/bin",
      HOME: "/home/x",
      GIT_AUTHOR_NAME: "Builder",
      ANTHROPIC_API_KEY: "sk-test",
      CLAUDE_AGENT_SDK_CLIENT_APP: "apptoria/9.9.9",
    });
  });

  it("points the agent's config and temp folders inside the factory data folder", () => {
    const env = buildAgentEnv({
      base: { PATH: "/bin", TMPDIR: "/tmp", Temp: "C:\\Temp" },
      apiKey: "sk-test",
      configDir: "/f/.apptoria/claude",
      tempDir: "/f/.apptoria/tmp",
    });
    expect(env.CLAUDE_CONFIG_DIR).toBe("/f/.apptoria/claude");
    expect(env.TMPDIR).toBe("/f/.apptoria/tmp");
    expect(env.TEMP).toBe("/f/.apptoria/tmp");
    expect(env.TMP).toBe("/f/.apptoria/tmp");
    expect(Object.values(env)).not.toContain("/tmp");
  });

  it("maps the request to SDK options", () => {
    const hook = async () => ({});
    const abortController = new AbortController();
    const options = buildQueryOptions(
      request({ fallbackModel: "claude-sonnet-5", effort: "high", maxTurns: 40 }),
      { env: { PATH: "/bin" }, hook, abortController },
    );
    expect(options).toEqual({
      model: "claude-opus-5-5",
      fallbackModel: "claude-sonnet-5",
      effort: "high",
      maxBudgetUsd: 2,
      maxTurns: 40,
      cwd: "/work",
      tools: ["Read", "Write", "Bash"],
      allowedTools: ["Read", "Write", "Bash", "StructuredOutput"],
      permissionMode: "dontAsk",
      permissionPrompts: "none",
      hooks: { PreToolUse: [{ hooks: [hook], onFailure: "block" }] },
      outputFormat: { type: "json_schema", schema: { type: "object" } },
      systemPrompt: { type: "preset", preset: "claude_code", append: "Follow the plan." },
      settingSources: [],
      strictMcpConfig: true,
      persistSession: false,
      env: { PATH: "/bin" },
      abortController,
    });
    const custom = buildQueryOptions(
      request({ systemPrompt: { kind: "custom", text: "Normalize." }, tools: [] }),
      { env: {}, hook, abortController },
    );
    expect(custom.systemPrompt).toBe("Normalize.");
    expect(custom.tools).toEqual([]);
    expect("fallbackModel" in custom).toBe(false);
    expect(sdkLoaded.value).toBe(false);
  });
});
