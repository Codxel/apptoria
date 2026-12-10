/**
 * The only module that loads `@anthropic-ai/claude-agent-sdk`, and only inside `run()` through a
 * dynamic import, so tests and CI never load it. Everything else here is type-only.
 */
import { mkdir } from "node:fs/promises";
import type {
  createSdkMcpServer,
  HookCallback,
  Options,
  tool,
} from "@anthropic-ai/claude-agent-sdk";
import {
  type AgentEngine,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentToolServer,
  mcpToolName,
} from "@apptoria/core";
import { spawnAgentProcess, stopProcessTree } from "../process/stop-tree.js";
import { CLAUDE_ENGINE } from "./descriptor.js";
import {
  ClaudeResultMapper,
  type DeniedToolCall,
  makePreToolUseHook,
  STRUCTURED_OUTPUT_TOOL,
} from "./map-result.js";

/** Reported to the SDK as `CLAUDE_AGENT_SDK_CLIENT_APP=apptoria/<version>`. */
export const APPTORIA_CLIENT_VERSION = "0.1.0";

export const MISSING_API_KEY_MESSAGE =
  "ANTHROPIC_API_KEY is not set. The Claude agent runner needs it in the environment. " +
  "For a key-free dry run set APPTORIA_AGENT_RUNNER=fake (with APPTORIA_FAKE_SCRIPT=<file>).";

/**
 * Variables the agent process inherits. `Options.env` replaces the process environment, so this
 * list is the whole environment apart from `request.env`, the key, and the client app tag.
 * `Path` is listed beside `PATH` because Windows spells it that way.
 */
export const AGENT_ENV_ALLOWLIST: readonly string[] = [
  "PATH",
  "Path",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "TEMP",
  "TMP",
  "TMPDIR",
  "LANG",
  "LC_ALL",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
];

/** Builds `Options.env`. `request.env` cannot set or override any `ANTHROPIC_*` variable. */
export function buildAgentEnv(input: {
  base: Record<string, string | undefined>;
  apiKey: string;
  extra?: Record<string, string>;
  version?: string;
  /** Sets `CLAUDE_CONFIG_DIR`, so the agent keeps its settings and caches here. */
  configDir?: string;
  /** Sets `TMPDIR`, `TEMP`, and `TMP`, so agent temp files stay here. */
  tempDir?: string;
}): Record<string, string> {
  const windows = process.platform === "win32";
  const allowed = new Set(
    windows ? AGENT_ENV_ALLOWLIST.map((k) => k.toUpperCase()) : AGENT_ENV_ALLOWLIST,
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(input.base)) {
    if (value !== undefined && allowed.has(windows ? key.toUpperCase() : key)) env[key] = value;
  }
  for (const [key, value] of Object.entries(input.extra ?? {})) {
    if (!key.toUpperCase().startsWith("ANTHROPIC_")) env[key] = value;
  }
  if (input.tempDir !== undefined) {
    for (const key of ["TMPDIR", "TEMP", "TMP"]) {
      for (const existing of Object.keys(env)) {
        if (existing.toUpperCase() === key) delete env[existing];
      }
      env[key] = input.tempDir;
    }
  }
  if (input.configDir !== undefined) env.CLAUDE_CONFIG_DIR = input.configDir;
  env.ANTHROPIC_API_KEY = input.apiKey;
  env.CLAUDE_AGENT_SDK_CLIENT_APP = `apptoria/${input.version ?? APPTORIA_CLIENT_VERSION}`;
  return env;
}

/** The two SDK functions that build in-process tool servers; injected so tests never load the SDK. */
export type McpFactories = { createSdkMcpServer: typeof createSdkMcpServer; tool: typeof tool };

/** Full names of every tool of the request's tool servers. */
export function toolServerNames(servers: readonly AgentToolServer[] | undefined): string[] {
  return (servers ?? []).flatMap((s) => s.tools.map((t) => mcpToolName(s.name, t.name)));
}

/** Maps provider-neutral tool servers to in-process SDK MCP servers (design 6.1). */
export function buildMcpServers(
  servers: readonly AgentToolServer[],
  mcp: McpFactories,
): NonNullable<Options["mcpServers"]> {
  const out: NonNullable<Options["mcpServers"]> = {};
  for (const server of servers) {
    out[server.name] = mcp.createSdkMcpServer({
      name: server.name,
      version: APPTORIA_CLIENT_VERSION,
      ...(server.instructions !== undefined ? { instructions: server.instructions } : {}),
      alwaysLoad: true,
      tools: server.tools.map((def) =>
        mcp.tool(
          def.name,
          def.description,
          def.inputShape,
          async (args) => {
            try {
              const result = await def.handler(args);
              return {
                content: [{ type: "text" as const, text: result.text }],
                ...(result.isError ? { isError: true } : {}),
              };
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error);
              return {
                content: [{ type: "text" as const, text: `The tool failed: ${message}` }],
                isError: true,
              };
            }
          },
          { annotations: { readOnlyHint: def.readOnly } },
        ),
      ),
    });
  }
  return out;
}

/**
 * Maps a request to SDK `Options` (design section 4.3). Every field name below was checked
 * against `sdk.d.ts` of `@anthropic-ai/claude-agent-sdk@0.3.337`; all exist as written in the
 * design, so no field was renamed or dropped.
 */
export function buildQueryOptions(
  request: AgentRunRequest,
  deps: {
    env: Record<string, string>;
    hook: HookCallback;
    abortController: AbortController;
    /** Required when the request has tool servers. */
    mcp?: McpFactories;
    /** Test only: tool names left out of `allowedTools`, to prove the engine refuses them. */
    withholdApproval?: readonly string[];
  },
): Options {
  const servers = request.toolServers ?? [];
  if (servers.length > 0 && deps.mcp === undefined) {
    throw new Error("buildQueryOptions needs the SDK tool server factories for tool servers");
  }
  const systemPrompt: Options["systemPrompt"] =
    request.systemPrompt.kind === "custom"
      ? request.systemPrompt.text
      : { type: "preset", preset: "claude_code", append: request.systemPrompt.append };
  return {
    model: request.model,
    ...(request.fallbackModel !== undefined ? { fallbackModel: request.fallbackModel } : {}),
    ...(request.effort !== undefined ? { effort: request.effort } : {}),
    maxBudgetUsd: request.maxBudgetUsd,
    ...(request.maxTurns !== undefined ? { maxTurns: request.maxTurns } : {}),
    cwd: request.cwd,
    ...(request.additionalDirectories !== undefined
      ? { additionalDirectories: request.additionalDirectories }
      : {}),
    tools: [...request.tools],
    // The structured answer tool and every tool server tool must be pre-approved too, or
    // dontAsk mode refuses them. The PreToolUse hook still decides each call.
    allowedTools: [...request.tools, STRUCTURED_OUTPUT_TOOL, ...toolServerNames(servers)].filter(
      (name) => !deps.withholdApproval?.includes(name),
    ),
    ...(servers.length > 0 && deps.mcp !== undefined
      ? { mcpServers: buildMcpServers(servers, deps.mcp) }
      : {}),
    permissionMode: "dontAsk",
    permissionPrompts: "none",
    // No matcher, so the hook sees every tool. A throwing hook blocks the call.
    hooks: { PreToolUse: [{ hooks: [deps.hook], onFailure: "block" }] },
    outputFormat: { type: "json_schema", schema: engineSchema(request.outputSchema) },
    systemPrompt,
    settingSources: [],
    strictMcpConfig: true,
    persistSession: false,
    env: deps.env,
    abortController: deps.abortController,
  };
}

/**
 * The Claude Code process validates the schema before the first call and rejects any `$schema`
 * dialect URL it does not bundle (2020-12 included). The dialect line adds nothing for the model,
 * so it is dropped at the top level; nested schemas never carry one.
 */
export function engineSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const { $schema: _dialect, ...rest } = schema;
  return rest;
}

function redact(text: string, secret: string): string {
  return secret.length > 0 ? text.split(secret).join("[redacted]") : text;
}

export type ClaudeAgentRunnerOptions = {
  /** Environment to read the key and allowlisted variables from. Default `process.env`. */
  env?: Record<string, string | undefined>;
  /** Version in the client app tag. */
  version?: string;
  /** Agent settings and caches (`CLAUDE_CONFIG_DIR`), created on first run. */
  configDir?: string;
  /** Agent temp folder (`TMPDIR`, `TEMP`, `TMP`), created on first run. */
  tempDir?: string;
  /**
   * API endpoint override, set only in code (tests against a local mock API). Never read from
   * the environment, so a stray `ANTHROPIC_BASE_URL` cannot send the key elsewhere.
   */
  apiBaseUrl?: string;
  /**
   * Test only, set only in code: tool names left out of the pre-approved list, so a test can
   * prove that the engine's permission mode refuses them and the refusal is classified.
   */
  withholdApproval?: readonly string[];
};

/** The `anthropic` engine: `AgentRunner` on the Claude Agent SDK, on the Operator's machine (phase 1). */
export class ClaudeAgentRunner implements AgentEngine {
  readonly descriptor = CLAUDE_ENGINE;
  private readonly env: Record<string, string | undefined> | undefined;
  private readonly version: string;
  private readonly configDir: string | undefined;
  private readonly tempDir: string | undefined;
  private readonly apiBaseUrl: string | undefined;
  private readonly withholdApproval: readonly string[] | undefined;

  constructor(options: ClaudeAgentRunnerOptions = {}) {
    this.env = options.env;
    this.version = options.version ?? APPTORIA_CLIENT_VERSION;
    this.configDir = options.configDir;
    this.tempDir = options.tempDir;
    this.apiBaseUrl = options.apiBaseUrl;
    this.withholdApproval = options.withholdApproval;
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const base = this.env ?? process.env;
    // Read at call time; passed only through Options.env, never logged or written.
    const apiKey = base.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) {
      // A result, not a throw, so the failure carries its cause (auth) and is not retried.
      const missing = new ClaudeResultMapper({ requestedModel: request.model });
      missing.fail(MISSING_API_KEY_MESSAGE);
      return missing.finish({ deniedToolCalls: [] });
    }

    for (const dir of [this.configDir, this.tempDir]) {
      if (dir !== undefined) await mkdir(dir, { recursive: true });
    }
    const sdk = await import("@anthropic-ai/claude-agent-sdk");
    const denials: DeniedToolCall[] = [];
    const abortController = new AbortController();
    const onAbort = () => abortController.abort();
    if (request.signal?.aborted) abortController.abort();
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const agentEnv = buildAgentEnv({
      base,
      apiKey,
      ...(request.env !== undefined ? { extra: request.env } : {}),
      version: this.version,
      ...(this.configDir !== undefined ? { configDir: this.configDir } : {}),
      ...(this.tempDir !== undefined ? { tempDir: this.tempDir } : {}),
    });
    if (this.apiBaseUrl !== undefined) agentEnv.ANTHROPIC_BASE_URL = this.apiBaseUrl;
    const options = buildQueryOptions(request, {
      env: agentEnv,
      hook: makePreToolUseHook(request.guard, denials),
      abortController,
      mcp: { createSdkMcpServer: sdk.createSdkMcpServer, tool: sdk.tool },
      ...(this.withholdApproval !== undefined ? { withholdApproval: this.withholdApproval } : {}),
    });
    const mapper = new ClaudeResultMapper({
      requestedModel: request.model,
      ...(request.fallbackModel !== undefined ? { fallbackModel: request.fallbackModel } : {}),
    });
    // Milestone 8 item 22: the agent process leads its own process group, so the factory can stop
    // it and everything it started (a dev server left running) when the session ends.
    const stop = request.stopProcessesOnEnd === true;
    let agentPid: number | undefined;
    if (stop) {
      options.spawnClaudeCodeProcess = (spawnOptions) => {
        const child = spawnAgentProcess(spawnOptions);
        agentPid = child.pid;
        return child;
      };
    }
    const started = Date.now();
    try {
      for await (const message of sdk.query({ prompt: request.prompt, options })) {
        request.onMessage?.(redact(JSON.stringify(message), apiKey));
        mapper.handle(message);
        // The first valid result is the result: stop the session before anything wakes it up.
        if (stop && mapper.hasValidResult()) {
          await stopProcessTree(agentPid);
          break;
        }
      }
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      mapper.fail(redact(text, apiKey));
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
      if (stop) await stopProcessTree(agentPid);
    }
    const result = mapper.finish({ deniedToolCalls: denials, elapsedMs: Date.now() - started });
    return { ...result, errors: result.errors.map((e) => redact(e, apiKey)) };
  }
}
