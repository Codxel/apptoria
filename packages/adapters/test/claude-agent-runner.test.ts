import { BRAIN_READ_SHAPE, BRAIN_SEARCH_SHAPE } from "@apptoria/brain-mcp";
import type { AgentRunRequest, AgentToolServer } from "@apptoria/core";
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
  type McpFactories,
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

  it("pre-approves tool server tools and maps the servers through the injected factories", async () => {
    const hook = vi.fn();
    const abortController = new AbortController();
    const server: AgentToolServer = {
      name: "brain",
      instructions: "Read-only brain.",
      tools: [
        {
          name: "brain_search",
          description: "Search",
          inputShape: BRAIN_SEARCH_SHAPE,
          readOnly: true,
          handler: async (input) => ({ text: `hit for ${(input as { query: string }).query}` }),
        },
        {
          name: "brain_read",
          description: "Read",
          inputShape: BRAIN_READ_SHAPE,
          readOnly: true,
          handler: async () => {
            throw new Error("disk gone");
          },
        },
      ],
    };
    const toolCalls: unknown[][] = [];
    const created: unknown[] = [];
    const marker = { type: "sdk", name: "brain", instance: "stub" };
    const mcp = {
      tool: (...args: unknown[]) => {
        toolCalls.push(args);
        return { name: args[0], handler: args[3] };
      },
      createSdkMcpServer: (options: unknown) => {
        created.push(options);
        return marker;
      },
    } as unknown as McpFactories;
    const options = buildQueryOptions(
      request({ tools: ["Read", "Glob", "Grep"], toolServers: [server] }),
      { env: {}, hook, abortController, mcp },
    );
    expect(options.allowedTools).toEqual([
      "Read",
      "Glob",
      "Grep",
      "StructuredOutput",
      "mcp__brain__brain_search",
      "mcp__brain__brain_read",
    ]);
    expect(options.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(options.mcpServers).toEqual({ brain: marker });
    expect(options.strictMcpConfig).toBe(true);
    expect(options.permissionMode).toBe("dontAsk");
    expect(created).toEqual([
      expect.objectContaining({
        name: "brain",
        version: "0.1.0",
        instructions: "Read-only brain.",
        alwaysLoad: true,
      }),
    ]);
    expect(toolCalls.map((c) => [c[0], c[1], c[4]])).toEqual([
      ["brain_search", "Search", { annotations: { readOnlyHint: true } }],
      ["brain_read", "Read", { annotations: { readOnlyHint: true } }],
    ]);
    const search = toolCalls[0]?.[3] as (a: unknown, e: unknown) => Promise<unknown>;
    expect(await search({ query: "auth" }, {})).toEqual({
      content: [{ type: "text", text: "hit for auth" }],
    });
    const read = toolCalls[1]?.[3] as (a: unknown, e: unknown) => Promise<unknown>;
    expect(await read({ path: "brain/x.md" }, {})).toEqual({
      content: [{ type: "text", text: "The tool failed: disk gone" }],
      isError: true,
    });
    expect(() =>
      buildQueryOptions(request({ toolServers: [server] }), { env: {}, hook, abortController }),
    ).toThrow("tool server factories");
    const plain = buildQueryOptions(request(), { env: {}, hook, abortController, mcp });
    expect("mcpServers" in plain).toBe(false);
    expect(sdkLoaded.value).toBe(false);
  });
});
