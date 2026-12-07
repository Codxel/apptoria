import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/** One scripted answer of the mock: a tool call, or text that ends the turn. */
export type MockStep = { toolUse: { name: string; input: unknown } } | { text: string };

/** A Messages API request of the agent loop, as the mock received it. */
export type CapturedRequest = {
  model?: string;
  tools: string[];
  system?: unknown;
  messages: unknown[];
};

export type MockApi = {
  url: string;
  /** Agent loop requests (those that offer StructuredOutput), in order. */
  readonly requests: CapturedRequest[];
  /** Replaces the script and clears the captured requests. */
  script(steps: MockStep[]): void;
  close(): Promise<void>;
};

const STRUCTURED_OUTPUT = "StructuredOutput";

/**
 * A stand-in for the Messages API. Each agent loop request (one that offers the StructuredOutput
 * tool) takes the next scripted step; once the script is used up, or for side requests such as
 * token counts, the mock ends the turn with text. No key, no network, no cost; the real Claude
 * Code process runs against it.
 */
export function startMockApi(initial: MockStep[] = []): Promise<MockApi> {
  let steps = [...initial];
  let next = 0;
  const requests: CapturedRequest[] = [];
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => {
      body += c;
    });
    req.on("end", () => {
      const parsed = (body ? JSON.parse(body) : {}) as {
        model?: string;
        system?: unknown;
        tools?: { name: string }[];
        messages?: unknown[];
      };
      if (!req.url?.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 10 }));
        return;
      }
      const tools = (parsed.tools ?? []).map((t) => t.name);
      let step: MockStep = { text: "done" };
      if (tools.includes(STRUCTURED_OUTPUT)) {
        requests.push({
          ...(parsed.model !== undefined ? { model: parsed.model } : {}),
          tools,
          ...(parsed.system !== undefined ? { system: parsed.system } : {}),
          messages: parsed.messages ?? [],
        });
        step = steps[next] ?? step;
        next++;
      }
      const usage = { input_tokens: 10, output_tokens: 5 };
      const message = {
        id: `msg_${requests.length}`,
        type: "message",
        role: "assistant",
        model: parsed.model,
      };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (event: string, data: unknown) =>
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      send("message_start", {
        type: "message_start",
        message: { ...message, content: [], stop_reason: null, stop_sequence: null, usage },
      });
      if ("toolUse" in step) {
        send("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: {
            type: "tool_use",
            id: `toolu_${next}`,
            name: step.toolUse.name,
            input: {},
          },
        });
        send("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(step.toolUse.input) },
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
          delta: { type: "text_delta", text: step.text },
        });
      }
      send("content_block_stop", { type: "content_block_stop", index: 0 });
      send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "toolUse" in step ? "tool_use" : "end_turn", stop_sequence: null },
        usage: { output_tokens: 5 },
      });
      send("message_stop", { type: "message_stop" });
      res.end();
    });
  });
  return new Promise((done) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      done({
        url: `http://127.0.0.1:${port}`,
        requests,
        script(newSteps) {
          steps = [...newSteps];
          next = 0;
          requests.length = 0;
        },
        close: () => new Promise<void>((closed) => server.close(() => closed())),
      });
    });
  });
}

/** The text of every tool result block in a request's messages. */
export function toolResultTexts(request: CapturedRequest): string[] {
  const out: string[] = [];
  for (const message of request.messages as { content?: unknown }[]) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: string; content?: unknown }[]) {
      if (block.type !== "tool_result") continue;
      if (typeof block.content === "string") out.push(block.content);
      else if (Array.isArray(block.content)) {
        for (const part of block.content as { type?: string; text?: string }[]) {
          if (part.type === "text" && typeof part.text === "string") out.push(part.text);
        }
      }
    }
  }
  return out;
}

/** Number of image blocks inside tool result blocks of a request's messages. */
export function toolResultImageCount(request: CapturedRequest): number {
  let count = 0;
  for (const message of request.messages as { content?: unknown }[]) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content as { type?: string; content?: unknown }[]) {
      if (block.type !== "tool_result" || !Array.isArray(block.content)) continue;
      for (const part of block.content as { type?: string }[]) {
        if (part.type === "image") count++;
      }
    }
  }
  return count;
}
