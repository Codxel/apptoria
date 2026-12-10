import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type { AgentRunRequest } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeResultMapper, isValidFinal } from "../src/claude/map-result.js";
import { FakeAgentRunner, FULL_REPLAN } from "../src/fake/fake-agent-runner.js";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { descendantsOf, parsePsTable, stopProcessTree } from "../src/process/stop-tree.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

/** Milestone 8 work package 3 in the adapters: items 18 to 22. */

const msg = (m: Record<string, unknown>) => m as unknown as SDKMessage;

function result(fields: Record<string, unknown>): SDKMessage {
  return msg({
    type: "result",
    subtype: "success",
    duration_ms: 100,
    duration_api_ms: 90,
    is_error: false,
    num_turns: 2,
    result: "done",
    stop_reason: "end_turn",
    total_cost_usd: 0.4,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: {},
    permission_denials: [],
    uuid: "u-1",
    session_id: "s-1",
    ...fields,
  });
}

describe("first valid builder result (milestone 8 item 22)", () => {
  it("knows a structurally valid final result", () => {
    expect(isValidFinal(result({ structured_output: { ok: 1 } }) as never)).toBe(true);
    expect(isValidFinal(result({}) as never)).toBe(false);
    expect(isValidFinal(result({ structured_output: {}, is_error: true }) as never)).toBe(false);
    expect(isValidFinal(result({ structured_output: {}, stop_reason: "refusal" }) as never)).toBe(
      false,
    );
  });

  it("keeps the first valid result; a later result or error only adds cost", () => {
    const mapper = new ClaudeResultMapper({ requestedModel: "m" });
    mapper.handle(result({ structured_output: { status: "completed" }, total_cost_usd: 1 }));
    expect(mapper.hasValidResult()).toBe(true);
    mapper.handle(
      result({
        subtype: "error_during_execution",
        is_error: true,
        errors: ["woke up"],
        total_cost_usd: 1.3,
      }),
    );
    mapper.fail("the process was stopped");
    expect(mapper.lateResultCount()).toBe(1);
    const mapped = mapper.finish({ deniedToolCalls: [] });
    expect(mapped.outcome).toBe("success");
    expect(mapped.structuredOutput).toEqual({ status: "completed" });
    expect(mapped.costUsd).toBe(1.3);
    expect(mapped.errors).toEqual([]);
  });

  it("still lets a later result replace one that was not valid", () => {
    const mapper = new ClaudeResultMapper({ requestedModel: "m" });
    mapper.handle(result({}));
    expect(mapper.hasValidResult()).toBe(false);
    mapper.handle(result({ structured_output: { ok: true } }));
    expect(mapper.finish({ deniedToolCalls: [] }).outcome).toBe("success");
  });
});

describe("stopProcessTree (milestone 8 item 22)", () => {
  it("parses ps output and finds every descendant", () => {
    const table = parsePsTable(
      "  1     0\n 10     1\n 11    10\n 12    11\nbad line\n 20     1\n 21    10\r\n",
    );
    expect(table).toEqual([
      [1, 0],
      [10, 1],
      [11, 10],
      [12, 11],
      [20, 1],
      [21, 10],
    ]);
    expect(descendantsOf(10, table)).toEqual([11, 21, 12]);
    expect(descendantsOf(99, table)).toEqual([]);
    // A loop in the table does not hang.
    expect(
      descendantsOf(5, [
        [6, 5],
        [5, 6],
      ]),
    ).toEqual([6]);
  });

  it("ignores a missing or invalid pid", async () => {
    await expect(stopProcessTree(undefined)).resolves.toBeUndefined();
    await expect(stopProcessTree(-1)).resolves.toBeUndefined();
  });

  it("stops a process and a child it left running", async () => {
    // A parent that starts a long-lived child and keeps waiting, like an agent with a dev server.
    const script = [
      "const { spawn } = require('node:child_process');",
      "const c = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
      "console.log(c.pid);",
      "setInterval(() => {}, 1000);",
    ].join("\n");
    const parent = spawn(process.execPath, ["-e", script], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const childPid = await new Promise<number>((resolvePid) => {
      parent.stdout.once("data", (d: Buffer) => resolvePid(Number(String(d).trim())));
    });
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    expect(alive(childPid)).toBe(true);
    await stopProcessTree(parent.pid);
    for (let i = 0; i < 50 && (alive(childPid) || alive(parent.pid as number)); i++) {
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(alive(childPid)).toBe(false);
    expect(alive(parent.pid as number)).toBe(false);
  }, 20_000);
});

function request(machine: AgentRunRequest["machine"], mode?: string): AgentRunRequest {
  return {
    machine,
    ...(mode ? { mode } : {}),
    tenantId: "local",
    projectId: "demo",
    taskId: "T-0001",
    provider: "anthropic",
    model: "m",
    maxBudgetUsd: 1,
    systemPrompt: { kind: "custom", text: "x" },
    prompt: "p",
    cwd: ".",
    tools: [],
    guard: () => ({ decision: "allow" }),
    outputSchema: { type: "object" },
  } as AgentRunRequest;
}

describe("fake engine scripts for light and adjust (milestone 8 items 18 and 20)", () => {
  const analysis = {
    summary: "A helper.",
    points: [
      {
        id: "P1",
        topic: "behavior",
        statement: "S",
        resolution: "R",
        source: { kind: "user", quote: "helper" },
        impact: "low",
        areas: ["other"],
        areaEffect: "touches",
      },
    ],
    questions: [],
    proposeClosing: false,
  };
  const plan = (n: number) => ({
    goal: "A helper.",
    stack: { name: "Node.js", reason: "Used." },
    scope: ["Helper"],
    outOfScope: [],
    acceptanceCriteria: Array.from({ length: n }, (_, i) => ({
      id: `AC${i + 1}`,
      text: "C",
      checkedBy: "test",
      pointIds: ["P1"],
    })),
    increments: Array.from({ length: n }, (_, i) => ({
      id: `I${i + 1}`,
      title: "T",
      criteria: [`AC${i + 1}`],
      usable: true,
    })),
    affectedFiles: ["src/a.ts"],
    captures: [],
    sensitiveAreas: [],
    contradictsBrain: [],
  });

  it("builds a light answer from the next analyze and plan entries and uses them up", async () => {
    const runner = FakeAgentRunner.fromScript({
      "supervisor:analyze": [analysis],
      "supervisor:plan": [plan(1)],
    });
    const light = await runner.run(request("supervisor", "light"));
    expect(light.outcome).toBe("success");
    expect(light.structuredOutput).toEqual({ analysis, plan: plan(1) });
    // Used up: a later analyze has no entry left.
    await expect(runner.run(request("supervisor", "analyze"))).rejects.toThrow(
      "call 2 was not scripted",
    );
  });

  it("keeps the entries for the full path when the light answer falls back", async () => {
    const runner = FakeAgentRunner.fromScript({
      "supervisor:analyze": [analysis],
      "supervisor:plan": [plan(4)],
    });
    await runner.run(request("supervisor", "light"));
    expect((await runner.run(request("supervisor", "analyze"))).structuredOutput).toEqual(analysis);
    expect((await runner.run(request("supervisor", "plan"))).structuredOutput).toEqual(plan(4));
  });

  it("fails the light call at no cost without entries, and asks for the full replan by default", async () => {
    const runner = FakeAgentRunner.fromScript({ normalizer: [{}] });
    const light = await runner.run(request("supervisor", "light"));
    expect(light).toMatchObject({ outcome: "error", costUsd: 0 });
    const adjust = await runner.run(request("supervisor", "adjust"));
    expect(adjust.structuredOutput).toEqual(FULL_REPLAN.structuredOutput);
  });

  it("accepts explicit light and adjust entries", async () => {
    const runner = FakeAgentRunner.fromScript({
      "supervisor:light": [{ analysis, plan: plan(1) }],
      "supervisor:adjust": [{ needsFullReplan: true, reason: "r" }],
    });
    expect((await runner.run(request("supervisor", "light"))).structuredOutput).toEqual({
      analysis,
      plan: plan(1),
    });
    expect((await runner.run(request("supervisor", "adjust"))).structuredOutput).toEqual({
      needsFullReplan: true,
      reason: "r",
    });
  });
});

describe("line counts for the project map (milestone 8 item 19)", () => {
  let base = "";
  afterEach(() => {
    if (base) rmSync(base, { recursive: true, force: true });
  });

  it("counts lines of tracked text files at a commit", async () => {
    base = tempBase("apptoria-lines-");
    const repo = makeRepo(base);
    writeIn(repo, "src/big file.ts", `${"x\n".repeat(320)}`);
    writeIn(repo, "src/small.ts", "a\nb\n");
    sh(repo, "add", "-A");
    sh(repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "-m", "files");
    const host = new LocalGitProjectHost({ worktreesDir: join(base, "home", "worktrees") });
    const project = {
      tenantId: "local",
      projectId: "demo",
      location: repo,
      createdAt: "2026-12-06T00:00:00.000Z",
    };
    const ws = await host.ensureWorkspace(project, {
      taskId: "T-0001",
      branch: "factory/T-0001-x",
    });
    const counts = await host.lineCounts(ws, sh(repo, "rev-parse", "HEAD"));
    expect(counts["src/big file.ts"]).toBe(320);
    expect(counts["src/small.ts"]).toBe(2);
  });
});
