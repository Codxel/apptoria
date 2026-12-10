import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createBrainToolServer } from "@apptoria/brain-mcp";
import type { AgentRunRequest, ToolGuard } from "@apptoria/core";
import { guardFor, supervisorPolicy } from "@apptoria/hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeAgentRunner, fakeMcpCall, fakeToolCalls } from "../src/fake/fake-agent-runner.js";
import { FileBrainReader } from "../src/fs/file-brain-reader.js";
import { makeRepo, sh, tempBase } from "./git-helpers.js";

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    machine: "normalizer",
    tenantId: "local",
    projectId: "demo",
    taskId: "T-0001",
    provider: "anthropic",
    model: "claude-haiku-4-5",
    maxBudgetUsd: 1,
    systemPrompt: { kind: "custom", text: "x" },
    prompt: "p",
    cwd: ".",
    tools: [],
    guard: () => ({ decision: "allow" }),
    outputSchema: { type: "object" },
    ...overrides,
  };
}

describe("FakeAgentRunner", () => {
  it("fills defaults and records requests", async () => {
    const runner = new FakeAgentRunner({
      handlers: { normalizer: () => ({ structuredOutput: { ok: true } }) },
    });
    const req = request();
    const result = await runner.run(req);
    expect(result).toEqual({
      outcome: "success",
      structuredOutput: { ok: true },
      costUsd: 0.01,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      requestedModel: "claude-haiku-4-5",
      modelsUsed: ["claude-haiku-4-5"],
      durationMs: 1,
      numTurns: 1,
      deniedToolCalls: [],
      errors: [],
    });
    expect(runner.requests).toEqual([req]);
  });

  it("selects machine:mode before machine and consumes arrays in order", async () => {
    const runner = new FakeAgentRunner({
      defaultCostUsd: 0.5,
      handlers: {
        supervisor: () => ({ text: "generic" }),
        "supervisor:analyze": [
          (_r, i) => ({ structuredOutput: { round: 1, i } }),
          (_r, i) => ({ structuredOutput: { round: 2, i }, outcome: "refusal", costUsd: 2 }),
        ],
      },
    });
    const a = await runner.run(request({ machine: "supervisor", mode: "analyze" }));
    const b = await runner.run(request({ machine: "supervisor", mode: "analyze" }));
    const c = await runner.run(request({ machine: "supervisor", mode: "plan" }));
    expect(a.structuredOutput).toEqual({ round: 1, i: 0 });
    expect(a.costUsd).toBe(0.5);
    expect(b).toMatchObject({
      structuredOutput: { round: 2, i: 1 },
      outcome: "refusal",
      costUsd: 2,
    });
    expect(c.text).toBe("generic");
    await expect(runner.run(request({ machine: "supervisor", mode: "analyze" }))).rejects.toThrow(
      /call 3 was not scripted/,
    );
  });

  it("throws on a missing handler", async () => {
    const runner = new FakeAgentRunner({ handlers: {} });
    await expect(runner.run(request({ machine: "builder" }))).rejects.toThrow(/no handler/);
  });

  it("runs simulated tool calls through the guard and records denials", async () => {
    const guard: ToolGuard = (call) => {
      const input = call.input as { command?: string };
      if (input.command === "git push") {
        return { decision: "deny", ruleId: "B1", reason: "no push" };
      }
      if (input.command === "boom") throw new Error("evaluator crashed");
      return { decision: "allow" };
    };
    const runner = new FakeAgentRunner({
      handlers: {
        builder: async (req) => {
          const { allowed, denied } = await fakeToolCalls(req, [
            { tool: "Bash", input: { command: "git push" } },
            { tool: "Bash", input: { command: "npm test" } },
            { tool: "Bash", input: { command: "boom" } },
          ]);
          return { text: `${allowed.length}/${denied.length}` };
        },
      },
    });
    const result = await runner.run(request({ machine: "builder", guard }));
    expect(result.text).toBe("1/2");
    expect(result.deniedToolCalls).toEqual([
      { tool: "Bash", ruleId: "B1", reason: "no push", input: { command: "git push" } },
      { tool: "Bash", ruleId: "guard_error", reason: "evaluator crashed" },
    ]);
  });
});

describe("fakeMcpCall", () => {
  const brain = { dir: "" };
  beforeEach(() => {
    brain.dir = tempBase("apptoria-fake-mcp-");
    mkdirSync(join(brain.dir, "factory"), { recursive: true });
    mkdirSync(join(brain.dir, "product", "brain"), { recursive: true });
    writeFileSync(join(brain.dir, "factory", "security.md"), "# Security\n\nNever log secrets.\n");
    writeFileSync(join(brain.dir, "product", "brain", "product.md"), "# Shop\n");
  });
  afterEach(() => {
    rmSync(brain.dir, { recursive: true, force: true });
  });

  function brainRequest(mcpTools: string[]): AgentRunRequest {
    const server = createBrainToolServer({
      reader: new FileBrainReader(),
      roots: {
        factoryBrainDir: join(brain.dir, "factory"),
        projectRoot: join(brain.dir, "product"),
      },
    });
    return request({
      toolServers: [server],
      guard: guardFor(supervisorPolicy({ readRoots: [brain.dir], mcpTools })),
    });
  }

  it("goes through the guard and returns real search results", async () => {
    const req = brainRequest(["mcp__brain__brain_search", "mcp__brain__brain_read"]);
    const out = await fakeMcpCall(req, "brain_search", { query: "security" });
    expect(out.denied).toBeUndefined();
    const parsed = JSON.parse(out.result?.text ?? "{}") as { results: { path: string }[] };
    expect(parsed.results[0]?.path).toBe("brain/security.md");
    const read = await fakeMcpCall(req, "brain_read", { path: "brain/product.md" });
    expect(read.result?.text).toContain("# Shop");
  });

  it("returns the guard denial, records it, and does not call the handler", async () => {
    const runner = new FakeAgentRunner({
      handlers: {
        normalizer: async (req) => {
          const out = await fakeMcpCall(req, "brain_search", { query: "security" });
          expect(out.denied?.ruleId).toBe("MCP1");
          expect(out.result).toBeUndefined();
          return { structuredOutput: {} };
        },
      },
    });
    const result = await runner.run(brainRequest([]));
    expect(result.deniedToolCalls.map((d) => d.ruleId)).toEqual(["MCP1"]);
  });

  it("validates the input shape and rejects an unknown tool", async () => {
    const req = brainRequest(["mcp__brain__brain_search"]);
    const bad = await fakeMcpCall(req, "brain_search", { query: "x", limit: 50 });
    expect(bad.denied).toBeUndefined();
    expect(bad.result?.isError).toBe(true);
    await expect(fakeMcpCall(req, "brain_write", {})).rejects.toThrow("brain_write");
  });
});

describe("FakeAgentRunner.fromScriptFile", () => {
  let base: string;
  let repo: string;

  beforeEach(() => {
    base = tempBase("apptoria-fake-");
    repo = makeRepo(base);
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  const identity = {
    GIT_AUTHOR_NAME: "Builder Bot",
    GIT_AUTHOR_EMAIL: "builder@example.com",
    GIT_COMMITTER_NAME: "Builder Bot",
    GIT_COMMITTER_EMAIL: "builder@example.com",
  };

  it("replays outputs and builder commits", async () => {
    const scriptPath = join(base, "script.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        normalizer: [{ title: "x" }],
        "supervisor:analyze": [{ round: 1 }, { round: 2 }],
        "supervisor:plan": [{ spec: true }],
        builder: [
          {
            files: { "src/a.ts": "export const a = 1;\n" },
            commit: "feat(T-0001): a",
            output: { summary: "a" },
          },
          { files: { "notes.txt": "no commit\n" } },
        ],
      }),
    );
    const runner = FakeAgentRunner.fromScriptFile(scriptPath);
    expect((await runner.run(request())).structuredOutput).toEqual({ title: "x" });
    const analyze = request({ machine: "supervisor", mode: "analyze" });
    expect((await runner.run(analyze)).structuredOutput).toEqual({ round: 1 });
    expect((await runner.run(analyze)).structuredOutput).toEqual({ round: 2 });
    expect(
      (await runner.run(request({ machine: "supervisor", mode: "plan" }))).structuredOutput,
    ).toEqual({ spec: true });

    const build = request({ machine: "builder", cwd: repo, env: identity });
    const first = await runner.run(build);
    expect(first.structuredOutput).toEqual({ summary: "a" });
    expect(readFileSync(join(repo, "src", "a.ts"), "utf8")).toBe("export const a = 1;\n");
    expect(sh(repo, "log", "-1", "--format=%s|%an|%ae")).toBe(
      "feat(T-0001): a|Builder Bot|builder@example.com",
    );
    const second = await runner.run(build);
    expect(second.structuredOutput).toBeUndefined();
    expect(existsSync(join(repo, "notes.txt"))).toBe(true);
    expect(sh(repo, "rev-list", "--count", "HEAD")).toBe("2");
  });

  it("refuses builder paths that escape the workspace", async () => {
    const runner = FakeAgentRunner.fromScript({ builder: [{ files: { "../evil.txt": "x" } }] });
    await expect(
      runner.run(request({ machine: "builder", cwd: repo, env: identity })),
    ).rejects.toThrow(/escapes/);
    expect(existsSync(join(base, "evil.txt"))).toBe(false);
  });

  it("rejects unknown keys and malformed scripts", () => {
    expect(() => FakeAgentRunner.fromScript({ reviewer: [] })).toThrow(/Unknown key/);
    expect(() => FakeAgentRunner.fromScript({ builder: [{ file: {} }] })).toThrow(/unknown key/);
    expect(() => FakeAgentRunner.fromScript([])).toThrow(/JSON object/);
    expect(() => FakeAgentRunner.fromScriptFile(join(base, "missing.json"))).toThrow(/Cannot read/);
  });

  it("replays a previewNote list as the wire output (milestone 6 design 8.4)", async () => {
    const answer = { summary: "s", steps: [], limitations: [] };
    const runner = FakeAgentRunner.fromScript({ previewNote: [answer] });
    const result = await runner.run(request({ machine: "previewNote" }));
    expect(result.structuredOutput).toEqual(answer);
  });

  it("replays a riskClassifier list as the wire output (milestone 4 design 4.4)", async () => {
    const answer = { level: "low", reasons: ["src/a.tsx changes copy only."] };
    const runner = FakeAgentRunner.fromScript({ riskClassifier: [answer] });
    const result = await runner.run(request({ machine: "riskClassifier" }));
    expect(result.structuredOutput).toEqual(answer);
    await expect(runner.run(request({ machine: "riskClassifier" }))).rejects.toThrow(
      /riskClassifier has 1 scripted calls/,
    );
  });

  it("replays a brainWriter list as the wire output (milestone 5 design 4.4)", async () => {
    const answer = { entries: [], covered: [], summary: "Nothing new." };
    const runner = FakeAgentRunner.fromScript({ brainWriter: [answer] });
    const result = await runner.run(request({ machine: "brainWriter" }));
    expect(result.structuredOutput).toEqual(answer);
    await expect(runner.run(request({ machine: "brainWriter" }))).rejects.toThrow(
      /brainWriter has 1 scripted calls/,
    );
  });

  it.each(["", "planted-flaw/"])(
    "loads examples/fake-run/%sscript.json with its riskClassifier list",
    async (name) => {
      const file = fileURLToPath(
        new URL(`../../../examples/fake-run/${name}script.json`, import.meta.url),
      );
      const runner = FakeAgentRunner.fromScriptFile(file);
      const result = await runner.run(request({ machine: "riskClassifier" }));
      expect(result.structuredOutput).toMatchObject({ level: expect.any(String) });
    },
  );
});
