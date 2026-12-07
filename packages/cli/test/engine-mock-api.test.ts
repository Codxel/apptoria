import { mkdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeAgentRunner } from "@apptoria/adapters";
import { guardFor, noToolsPolicy, supervisorPolicy } from "@apptoria/hooks";
import { NormalizerOutputSchema, wireJsonSchema } from "@apptoria/machines";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { claudeBinary } from "./claude-binary.js";

const ANSWER = { title: "Add a health check", kind: "feature", description: "d", language: "en" };

/**
 * A stand-in for the Messages API: the first call answers through the StructuredOutput tool,
 * later calls end the turn. No key, no network, no cost; the real Claude Code process runs.
 */
function mockApi(): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const parsed = (body ? JSON.parse(body) : {}) as {
        model?: string;
        stream?: boolean;
        tools?: { name: string }[];
        messages?: unknown[];
      };
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      const answered = JSON.stringify(parsed.messages ?? []).includes("tool_result");
      const offered = (parsed.tools ?? []).some((t) => t.name === "StructuredOutput");
      const block =
        !answered && offered
          ? { type: "tool_use", id: "toolu_1", name: "StructuredOutput", input: ANSWER }
          : { type: "text", text: "done" };
      const stop = block.type === "tool_use" ? "tool_use" : "end_turn";
      const usage = { input_tokens: 10, output_tokens: 5 };
      const message = { id: "msg_1", type: "message", role: "assistant", model: parsed.model };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (event: string, data: unknown) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send("message_start", {
        type: "message_start",
        message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage },
      });
      if (block.type === "tool_use") {
        send("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { ...block, input: {} },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(ANSWER) },
        });
      } else {
        send("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "" },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "done" },
        });
      }
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: stop, stop_sequence: null },
        usage: { output_tokens: 5 },
      });
      send("message_stop", { type: "message_stop" });
      res.end();
    });
  });
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      done({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

const bin = claudeBinary();

describe.skipIf(bin === undefined)("Claude engine against a mock API", { timeout: 90_000 }, () => {
  let api: { server: Server; url: string };
  const home = join(tmpdir(), "apptoria-engine-mock");

  beforeAll(async () => {
    mkdirSync(home, { recursive: true });
    api = await mockApi();
  });

  afterAll(() => {
    api.server.close();
  });

  const runner = () =>
    new ClaudeAgentRunner({
      env: { ...process.env, ANTHROPIC_API_KEY: "sk-ant-not-a-real-key" },
      apiBaseUrl: api.url,
      configDir: join(home, "claude"),
      tempDir: join(home, "tmp"),
    });

  it.each([
    ["a machine with no tools", [] as string[], noToolsPolicy()],
    ["a read-only machine", ["Read", "Grep", "Glob"], supervisorPolicy({ readRoots: [home] })],
  ])("delivers structured output for %s", async (_label, tools, policy) => {
    const result = await runner().run({
      machine: "normalizer",
      tenantId: "local",
      projectId: "demo",
      taskId: "T-0001",
      provider: "anthropic",
      model: "claude-haiku-5-5",
      maxBudgetUsd: 1,
      maxTurns: 3,
      cwd: home,
      tools,
      prompt: "add a health check",
      systemPrompt: { kind: "custom", text: "Answer with the structured output." },
      outputSchema: wireJsonSchema(NormalizerOutputSchema),
      guard: guardFor(policy),
    });
    expect(result.deniedToolCalls).toEqual([]);
    expect(result.errors).toEqual([]);
    expect(result.outcome).toBe("success");
    expect(result.structuredOutput).toEqual(ANSWER);
  });
});
