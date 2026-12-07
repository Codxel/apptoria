import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAgentRunner, FileBrainReader } from "@apptoria/adapters";
import { BRAIN_TOOL_NAMES, createBrainToolServer } from "@apptoria/brain-mcp";
import type { AgentRunRequest } from "@apptoria/core";
import { guardFor, noToolsPolicy, supervisorPolicy, type ToolPolicy } from "@apptoria/hooks";
import { NormalizerOutputSchema, wireJsonSchema } from "@apptoria/machines";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claudeBinary } from "./claude-binary.js";
import { type MockApi, startMockApi, toolResultTexts } from "./mock-api.js";

const ANSWER = { title: "Add a health check", kind: "feature", description: "d", language: "en" };
const ANSWER_STEP = { toolUse: { name: "StructuredOutput", input: ANSWER } };

const bin = claudeBinary();

describe.skipIf(bin === undefined)("Claude engine against a mock API", { timeout: 90_000 }, () => {
  let api: MockApi;
  const home = join(tmpdir(), "apptoria-engine-mock");
  const factoryBrainDir = join(home, "factory-brain");
  const projectRoot = join(home, "product");

  beforeAll(async () => {
    mkdirSync(factoryBrainDir, { recursive: true });
    mkdirSync(join(projectRoot, "brain"), { recursive: true });
    writeFileSync(
      join(factoryBrainDir, "security.md"),
      "# Security\n\nParameterize every SQL query.\n",
    );
    writeFileSync(join(projectRoot, "brain", "product.md"), "# Shop\n\nA small shop.\n");
    api = await startMockApi();
  });

  afterAll(async () => {
    await api.close();
  });

  const runner = () =>
    new ClaudeAgentRunner({
      env: { ...process.env, ANTHROPIC_API_KEY: "sk-ant-not-a-real-key" },
      apiBaseUrl: api.url,
      configDir: join(home, "claude"),
      tempDir: join(home, "tmp"),
    });

  const request = (
    tools: string[],
    policy: ToolPolicy,
    extra: Partial<AgentRunRequest> = {},
  ): AgentRunRequest => ({
    machine: "normalizer",
    tenantId: "local",
    projectId: "demo",
    taskId: "T-0001",
    provider: "anthropic",
    model: "claude-haiku-5-5",
    maxBudgetUsd: 1,
    maxTurns: 4,
    cwd: home,
    tools,
    prompt: "add a health check",
    systemPrompt: { kind: "custom", text: "Answer with the structured output." },
    outputSchema: wireJsonSchema(NormalizerOutputSchema),
    guard: guardFor(policy),
    ...extra,
  });

  it.each([
    ["a machine with no tools", [] as string[], noToolsPolicy()],
    ["a read-only machine", ["Read", "Grep", "Glob"], supervisorPolicy({ readRoots: [home] })],
  ])("delivers structured output for %s", async (_label, tools, policy) => {
    api.script([ANSWER_STEP]);
    const result = await runner().run(request(tools, policy));
    expect(result.deniedToolCalls).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.outcome).toBe("success");
    expect(result.structuredOutput).toEqual(ANSWER);
  });

  // E3: a brain tool the engine would refuse unless pre-approved (the milestone 1 class of bug).
  it("round-trips a brain tool call for the Supervisor policy", async () => {
    api.script([
      { toolUse: { name: "mcp__brain__brain_search", input: { query: "sql query" } } },
      ANSWER_STEP,
    ]);
    const server = createBrainToolServer({
      reader: new FileBrainReader(),
      roots: { factoryBrainDir, projectRoot },
    });
    const policy = supervisorPolicy({
      readRoots: [projectRoot, factoryBrainDir],
      mcpTools: [...BRAIN_TOOL_NAMES],
    });
    const result = await runner().run(
      request(["Read", "Grep", "Glob"], policy, {
        machine: "supervisor",
        mode: "analyze",
        cwd: projectRoot,
        toolServers: [server],
      }),
    );
    expect(result.deniedToolCalls).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.outcome).toBe("success");
    expect(result.structuredOutput).toEqual(ANSWER);
    expect(api.requests[0]?.tools).toEqual(expect.arrayContaining([...BRAIN_TOOL_NAMES]));
    const results = toolResultTexts(api.requests[1] ?? { tools: [], messages: [] });
    const hit = results.find((t) => t.includes('"results"'));
    expect(hit).toBeDefined();
    const parsed = JSON.parse(hit as string) as { results: { layer: string; path: string }[] };
    expect(parsed.results[0]).toMatchObject({ layer: "factory", path: "brain/security.md" });
  });
});
