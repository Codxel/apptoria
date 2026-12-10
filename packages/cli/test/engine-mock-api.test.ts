import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAgentRunner, FileBrainReader } from "@apptoria/adapters";
import { BRAIN_TOOL_NAMES, createBrainToolServer } from "@apptoria/brain-mcp";
import type { AgentRunRequest, Machine, Task } from "@apptoria/core";
import {
  approverPolicy,
  brainWriterPolicy,
  builderPolicy,
  guardFor,
  noToolsPolicy,
  reviewerPolicy,
  riskClassifierPolicy,
  supervisorPolicy,
  type ToolPolicy,
} from "@apptoria/hooks";
import {
  brainWriterCall,
  type MachineCall,
  NormalizerOutputSchema,
  previewNoteCall,
  riskClassifierCall,
  runMachine,
  validateBrainWriterOutput,
  validatePreviewNote,
  WIRE_SCHEMAS,
  type WireSchemaKey,
  wireJsonSchema,
} from "@apptoria/machines";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import { riskFixture } from "../../core/test/risk-fixture.js";
import { learningInput } from "../../machines/test/fixtures.js";
import { claudeBinary } from "./claude-binary.js";
import { ENGINE_SAMPLES } from "./engine-samples.js";
import { type MockApi, startMockApi, toolResultImageCount, toolResultTexts } from "./mock-api.js";

const ANSWER = { title: "Add a health check", kind: "feature", description: "d", language: "en" };
const ANSWER_STEP = { toolUse: { name: "StructuredOutput", input: ANSWER } };

const bin = claudeBinary();

/** A 1x1 transparent PNG. */
const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

const TASK: Task = {
  id: "T-0001",
  tenantId: "local",
  projectId: "demo",
  source: "manual",
  kind: "feature",
  title: "Add a health check",
  description: "add a health check",
  attachments: [],
  priority: "normal",
  requestedBy: "operator",
  budgetUsd: 10,
  previews: { mode: "off" },
  language: "en",
  createdAt: "2026-12-06T10:00:00.000Z",
};

it.skipIf(!process.env.CI)(
  "has the engine binary in CI, so the engine tests never skip there",
  () => {
    expect(bin).toBeDefined();
  },
);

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

type Wiring = {
  machine: Machine;
  mode?: string;
  tools: string[];
  policy: ToolPolicy;
  brain: boolean;
};

describe.skipIf(bin === undefined)(
  "every wire schema and policy against the real engine",
  { timeout: 120_000 },
  () => {
    let api: MockApi;
    const home = join(tmpdir(), "apptoria-engine-wiring");
    const factoryBrainDir = join(home, "factory-brain");
    const worktree = join(home, "product");
    const screenshots = join(home, "runs", "T-0001", "04-review", "round-1", "screenshots");
    const READ = ["Read", "Glob", "Grep"];

    beforeAll(async () => {
      mkdirSync(factoryBrainDir, { recursive: true });
      mkdirSync(join(worktree, "brain"), { recursive: true });
      mkdirSync(screenshots, { recursive: true });
      writeFileSync(join(factoryBrainDir, "security.md"), "# Security\n\nParameterize SQL.\n");
      writeFileSync(join(worktree, "brain", "product.md"), "# Shop\n\nA small shop.\n");
      writeFileSync(join(screenshots, "home-desktop.png"), PNG_1X1);
      api = await startMockApi();
    });

    afterAll(async () => {
      await api.close();
    });

    const runner = (extra: { withholdApproval?: string[] } = {}) =>
      new ClaudeAgentRunner({
        env: { ...process.env, ANTHROPIC_API_KEY: "sk-ant-not-a-real-key" },
        apiBaseUrl: api.url,
        configDir: join(home, "claude"),
        tempDir: join(home, "tmp"),
        ...extra,
      });

    const brainServer = () =>
      createBrainToolServer({
        reader: new FileBrainReader(),
        roots: { factoryBrainDir, projectRoot: worktree },
      });
    const mcpTools = [...BRAIN_TOOL_NAMES];
    const supervisor = (mode: string): Wiring => ({
      machine: "supervisor",
      mode,
      tools: READ,
      policy: supervisorPolicy({ readRoots: [worktree, factoryBrainDir], mcpTools }),
      brain: true,
    });

    // The real tools and policy each machine runs with (design 9, E2).
    const WIRING: Record<WireSchemaKey, Wiring> = {
      normalizer: { machine: "normalizer", tools: [], policy: noToolsPolicy(), brain: false },
      supervisorAnalyze: supervisor("analyze"),
      supervisorPlan: supervisor("plan"),
      supervisorScope: supervisor("scope"),
      supervisorRefresh: supervisor("refresh"),
      supervisorLight: supervisor("light"),
      supervisorAdjust: supervisor("adjust"),
      supervisorReduce: supervisor("reduce"),
      builder: {
        machine: "builder",
        tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
        policy: builderPolicy({ worktree, mcpTools }),
        brain: true,
      },
      reviewer: {
        machine: "securityReviewer",
        tools: READ,
        policy: reviewerPolicy({ worktree, mcpTools }),
        brain: true,
      },
      approver: {
        machine: "approver",
        tools: [],
        policy: approverPolicy({ mcpTools }),
        brain: true,
      },
      riskClassifier: {
        machine: "riskClassifier",
        tools: [],
        policy: riskClassifierPolicy(),
        brain: false,
      },
      brainWriter: {
        machine: "brainWriter",
        tools: [],
        policy: brainWriterPolicy({ mcpTools }),
        brain: true,
      },
      previewNote: { machine: "previewNote", tools: [], policy: noToolsPolicy(), brain: false },
      answerInterpretation: {
        machine: "normalizer",
        mode: "answer",
        tools: [],
        policy: noToolsPolicy(),
        brain: false,
      },
    };

    const request = (key: WireSchemaKey, extra: Partial<AgentRunRequest> = {}): AgentRunRequest => {
      const w = WIRING[key];
      return {
        machine: w.machine,
        ...(w.mode !== undefined ? { mode: w.mode } : {}),
        tenantId: "local",
        projectId: "demo",
        taskId: "T-0001",
        provider: "anthropic",
        model: "claude-haiku-5-5",
        maxBudgetUsd: 1,
        maxTurns: 6,
        cwd: worktree,
        tools: w.tools,
        ...(w.brain ? { toolServers: [brainServer()] } : {}),
        prompt: "answer",
        systemPrompt: { kind: "custom", text: "Answer with the structured output." },
        outputSchema: wireJsonSchema(WIRE_SCHEMAS[key]),
        guard: guardFor(w.policy),
        ...extra,
      };
    };

    // E2: structured output for every schema with the machine's real tools and policy.
    it.each(Object.keys(WIRE_SCHEMAS) as WireSchemaKey[])(
      "delivers structured output for %s",
      async (key) => {
        const sample = ENGINE_SAMPLES[key];
        expect(sample, `no engine sample for ${key}`).toBeDefined();
        api.script([{ toolUse: { name: "StructuredOutput", input: sample } }]);
        const result = await runner().run(request(key));
        expect(result.deniedToolCalls).toEqual([]);
        expect(result.errors).toEqual([]);
        expect(result.outcome).toBe("success");
        const parsed = WIRE_SCHEMAS[key].safeParse(result.structuredOutput);
        expect(parsed.error?.issues ?? []).toEqual([]);
      },
    );

    // Milestone 8 item 22: the builder's agent runs in its own process group and is stopped when
    // its first valid result arrives; the result stands.
    it("keeps the builder's first valid result when the factory stops its processes", async () => {
      api.script([{ toolUse: { name: "StructuredOutput", input: ENGINE_SAMPLES.builder } }]);
      const result = await runner().run(request("builder", { stopProcessesOnEnd: true }));
      expect(result.errors).toEqual([]);
      expect(result.outcome).toBe("success");
      expect(WIRE_SCHEMAS.builder.safeParse(result.structuredOutput).success).toBe(true);
    });

    // E3 for a reviewer and the approver.
    it.each(["reviewer", "approver"] as const)(
      "round-trips a brain tool call for the %s",
      async (key) => {
        api.script([
          { toolUse: { name: "mcp__brain__brain_search", input: { query: "sql" } } },
          { toolUse: { name: "StructuredOutput", input: ENGINE_SAMPLES[key] } },
        ]);
        const result = await runner().run(request(key));
        expect(result.deniedToolCalls).toEqual([]);
        expect(result.outcome).toBe("success");
        const results = toolResultTexts(api.requests[1] ?? { tools: [], messages: [] });
        expect(results.some((t) => t.includes("brain/security.md"))).toBe(true);
      },
    );

    const machineCall = (key: WireSchemaKey): MachineCall<unknown> => {
      const req = request(key);
      return {
        machine: req.machine,
        step: "review",
        round: 1,
        systemPrompt: req.systemPrompt,
        prompt: req.prompt,
        promptVersion: "test",
        cwd: req.cwd,
        tools: req.tools,
        ...(req.toolServers !== undefined ? { toolServers: req.toolServers } : {}),
        guard: req.guard,
        wireSchema: WIRE_SCHEMAS[key],
        schema: WIRE_SCHEMAS[key],
      };
    };
    const machineContext = (r: ClaudeAgentRunner) => ({
      runner: r,
      config: factoryConfig,
      task: TASK,
      remainingBudgetUsd: 5,
    });

    // E4: a refused call is recorded, classified, and retried only when a retry can help.
    // Bash is not even offered to a reviewer, so the engine answers it without asking the
    // guard; a Read of a builder transcript is offered and the guard refuses it (G3).
    it("records a guard denial and retries the model's missing output once", async () => {
      const transcript = join(home, "runs", "T-0001", "02-build", "I1-a1", "transcript.jsonl");
      mkdirSync(join(transcript, ".."), { recursive: true });
      writeFileSync(transcript, "{}\n");
      api.script([
        { toolUse: { name: "Bash", input: { command: "cat /etc/passwd" } } },
        { toolUse: { name: "Read", input: { file_path: transcript } } },
        { text: "I cannot answer." },
      ]);
      const result = await runMachine(machineContext(runner()), machineCall("reviewer"));
      expect(api.requests[0]?.tools).not.toContain("Bash");
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.cause).toBe("model_output");
      expect(result.metas).toHaveLength(2);
      expect(result.metas[0]?.denied).toEqual([{ tool: "Read", ruleId: "G3" }]);
    });

    it("classifies a tool the engine refused as tool_refused and runs once", async () => {
      api.script([
        { toolUse: { name: "mcp__brain__brain_search", input: { query: "sql" } } },
        { text: "The tool was refused." },
        { toolUse: { name: "mcp__brain__brain_search", input: { query: "sql" } } },
        { text: "The tool was refused." },
      ]);
      const r = runner({ withholdApproval: ["mcp__brain__brain_search"] });
      const result = await runMachine(machineContext(r), machineCall("reviewer"));
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.cause).toBe("tool_refused");
      expect(result.metas).toHaveLength(1);
      expect(result.metas[0]?.denied).toContainEqual({
        tool: "mcp__brain__brain_search",
        ruleId: "engine_permission",
      });
      // One engine run: only one request opens a conversation.
      const opening = api.requests[0]?.messages.length;
      expect(api.requests.filter((r) => r.messages.length === opening)).toHaveLength(1);
    });

    // E7 (milestone 4): the real classifier call, built from a rule fixture, through the engine.
    it("runs the risk classifier call with no tool but the structured answer", async () => {
      const fixture = riskFixture("sql-in-component");
      const answer = {
        level: "high",
        reasons: ["src/components/Welcome.tsx holds a SQL query inside a UI file."],
      };
      api.script([{ toolUse: { name: "StructuredOutput", input: answer } }]);
      const spec = {
        schemaVersion: 1 as const,
        taskId: "T-0001",
        goal: "Change the welcome text.",
        stack: { name: "Next.js", reason: "The existing codebase uses it." },
        scope: ["Welcome section"],
        outOfScope: [],
        acceptanceCriteria: [
          { id: "AC1", text: "The new text shows.", checkedBy: "test" as const, pointIds: [] },
        ],
        increments: [{ id: "I1", title: "Text", criteria: ["AC1"], usable: true }],
        affectedFiles: ["src/components/Welcome.tsx"],
        captures: [],
        sensitiveAreas: [],
        contradictsBrain: [],
      };
      const call = riskClassifierCall({
        task: TASK,
        spec,
        round: 1,
        files: fixture.input.files,
        patch: fixture.patch,
        maxPatchChars: 100_000,
        criticalGlobs: [],
        brain: {
          core: [{ layer: "factory", path: "brain/security.md", text: "# Security\n" }],
          decisions: [],
          others: [],
          lessons: [],
        },
        cwd: worktree,
        guard: guardFor(riskClassifierPolicy()),
      });
      const result = await runMachine(machineContext(runner()), call);
      // The engine always lists its own placeholder for deferred tools; it is not callable work.
      const offered = (api.requests[0]?.tools ?? []).filter((t) => t !== "DeferredToolPlaceholder");
      expect(offered).toEqual(["StructuredOutput"]);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.output).toEqual(answer);
      expect(result.metas).toHaveLength(1);
      expect(result.metas[0]).toMatchObject({ machine: "riskClassifier", step: "risk", round: 1 });
      expect(result.metas[0]?.denied ?? []).toEqual([]);
    });

    // E8 (milestone 5): the real brain writer call, built from a fixture, through the engine.
    it("runs the brain writer call with the two brain tools and the structured answer only", async () => {
      const answer = {
        entries: [
          {
            kind: "decision",
            scope: "project",
            title: "Drivers see only their own orders",
            tags: ["orders"],
            context: "The visibility of orders was settled in the analysis.",
            statement: "A driver sees only the orders assigned to them.",
            consequences: "Every order query filters by the signed-in driver.",
            appliesTo: ["all"],
            evidence: [{ kind: "answer", ref: "R1/Q1" }],
            supersedes: "",
          },
        ],
        covered: [],
        summary: "One decision.",
      };
      api.script([
        { toolUse: { name: "mcp__brain__brain_search", input: { query: "orders driver" } } },
        { toolUse: { name: "StructuredOutput", input: answer } },
      ]);
      const brain = {
        core: [{ layer: "factory" as const, path: "brain/security.md", text: "# Security\n" }],
        decisions: [],
        others: [],
        lessons: [],
      };
      const call = brainWriterCall({
        task: TASK,
        learning: learningInput,
        limits: { lessons: 3, decisions: 2, glossary: 3, conventions: 1 },
        brain,
        cwd: worktree,
        guard: guardFor(brainWriterPolicy({ mcpTools })),
        toolServers: [brainServer()],
        validate: (output) =>
          validateBrainWriterOutput(output, {
            input: learningInput,
            limits: { lessons: 3, decisions: 2, glossary: 3, conventions: 1 },
            brain,
            internalTerms: ["claude-sonnet-5-5", "anthropic"],
          }),
      });
      const result = await runMachine(machineContext(runner()), call);
      const offered = (api.requests[0]?.tools ?? []).filter((t) => t !== "DeferredToolPlaceholder");
      expect([...offered].sort()).toEqual(["StructuredOutput", ...BRAIN_TOOL_NAMES].sort());
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.output).toEqual(answer);
      expect(result.metas).toHaveLength(1);
      expect(result.metas[0]).toMatchObject({ machine: "brainWriter", step: "learn" });
      expect(result.metas[0]?.denied ?? []).toEqual([]);
    });

    // E9 (milestone 6): the real "what to test" note call, built from a fixture, through the engine.
    it("runs the preview note call with no tool but the structured answer", async () => {
      const answer = ENGINE_SAMPLES.previewNote;
      api.script([{ toolUse: { name: "StructuredOutput", input: answer } }]);
      const increment = { id: "I1", title: "Health page", criteria: ["AC1"], usable: true };
      const spec = {
        schemaVersion: 1 as const,
        taskId: "T-0001",
        goal: "A health page.",
        stack: { name: "Next.js", reason: "The existing codebase uses it." },
        scope: ["Health page"],
        outOfScope: [],
        acceptanceCriteria: [
          {
            id: "AC1",
            text: "The page says the app runs.",
            checkedBy: "manual" as const,
            pointIds: [],
          },
        ],
        increments: [increment],
        affectedFiles: ["src/app/health/page.tsx"],
        captures: [],
        sensitiveAreas: [],
        contradictsBrain: [],
      };
      const call = previewNoteCall({
        task: { ...TASK, previews: { mode: "per_milestone" } },
        spec,
        increment,
        builtBefore: [],
        notBuilt: [],
        sampleData: "none",
        limits: { maxSteps: 8 },
        cwd: worktree,
        guard: guardFor(noToolsPolicy()),
        validate: (output) =>
          validatePreviewNote(output, { increment, builtBefore: [], maxSteps: 8 }),
      });
      const result = await runMachine(machineContext(runner()), call);
      const offered = (api.requests[0]?.tools ?? []).filter((t) => t !== "DeferredToolPlaceholder");
      expect(offered).toEqual(["StructuredOutput"]);
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      expect(result.output).toEqual(answer);
      expect(result.metas).toHaveLength(1);
      expect(result.metas[0]).toMatchObject({ machine: "previewNote", step: "preview_note" });
      expect(result.metas[0]?.denied ?? []).toEqual([]);
    });

    // E5: the built-in Read hands a PNG to the model as an image.
    it("delivers a screenshot read by the ui reviewer as an image block", async () => {
      api.script([
        { toolUse: { name: "Read", input: { file_path: join(screenshots, "home-desktop.png") } } },
        { toolUse: { name: "StructuredOutput", input: ENGINE_SAMPLES.reviewer } },
      ]);
      const policy = reviewerPolicy({ worktree, screenshotsDir: screenshots, mcpTools });
      const result = await runner().run(
        request("reviewer", {
          machine: "uiReviewer",
          additionalDirectories: [screenshots],
          guard: guardFor(policy),
        }),
      );
      expect(result.deniedToolCalls).toEqual([]);
      expect(result.outcome).toBe("success");
      expect(toolResultImageCount(api.requests[1] ?? { tools: [], messages: [] })).toBe(1);
    });

    // E6: four engine processes share one config folder at the same time.
    it("runs four reviews at once with one config folder", async () => {
      api.script(
        Array.from({ length: 4 }, () => ({
          toolUse: { name: "StructuredOutput", input: ENGINE_SAMPLES.reviewer },
        })),
      );
      const machines: Machine[] = ["securityReviewer", "uxReviewer", "uiReviewer", "codeReviewer"];
      const results = await Promise.all(
        machines.map((machine) => runner().run(request("reviewer", { machine }))),
      );
      for (const result of results) {
        expect(result.errors).toEqual([]);
        expect(result.outcome).toBe("success");
      }
    });
  },
);
