import { readFileSync } from "node:fs";
import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import {
  type AgentEngine,
  type AgentRunRequest,
  type AgentRunResult,
  type AgentToolResult,
  ALL_CAPABILITIES,
  type EngineCatalog,
  type EngineDescriptor,
  lightFallbackReasons,
  mcpToolName,
  SupervisorLightOutputSchema,
} from "@apptoria/core";
import { git } from "../git/git.js";

export type FakeResult = Partial<AgentRunResult> & { structuredOutput?: unknown };

/** `callIndex` counts earlier calls with the same handler key, from 0. */
export type FakeHandler = (
  request: AgentRunRequest,
  callIndex: number,
) => FakeResult | Promise<FakeResult>;

/** Keyed by `machine` or `machine:mode` (the more specific key wins). */
export type FakeHandlers = Record<string, FakeHandler | FakeHandler[]>;

export type FakeAgentRunnerOptions = {
  handlers: FakeHandlers;
  /** Cost reported when a handler does not set one. Default 0.01. */
  defaultCostUsd?: number;
};

type Denial = AgentRunResult["deniedToolCalls"][number];

/** Denials recorded by `fakeToolCalls` during a run, merged into the result by the runner. */
const recordedDenials = new WeakMap<AgentRunRequest, Denial[]>();

export type FakeToolCall = { tool: string; input: unknown };

/**
 * Runs simulated tool calls through `request.guard`, the same guard the real runner wires into
 * the PreToolUse hook. Returns the calls the guard allowed (the handler applies those) and the
 * denials, which are also recorded so the runner reports them in `deniedToolCalls`. A guard that
 * throws counts as a deny (fail closed).
 */
export async function fakeToolCalls(
  request: AgentRunRequest,
  calls: FakeToolCall[],
): Promise<{ allowed: FakeToolCall[]; denied: Denial[] }> {
  const allowed: FakeToolCall[] = [];
  const denied: Denial[] = [];
  for (const call of calls) {
    let denial: Denial | undefined;
    try {
      const decision = await request.guard({
        tool: call.tool,
        input: call.input,
        cwd: request.cwd,
      });
      if (decision.decision === "deny") {
        denial = {
          tool: call.tool,
          ruleId: decision.ruleId,
          reason: decision.reason,
          input: call.input,
        };
      }
    } catch (error) {
      denial = {
        tool: call.tool,
        ruleId: "guard_error",
        reason: error instanceof Error ? error.message : String(error),
      };
    }
    if (denial) denied.push(denial);
    else allowed.push(call);
  }
  const list = recordedDenials.get(request);
  if (list) list.push(...denied);
  return { allowed, denied };
}

/**
 * Simulates a tool server call: finds `tool` in `request.toolServers`, runs `request.guard` with
 * the full MCP name (a denial is recorded like `fakeToolCalls` does), validates the input against
 * the tool's input shape, and calls the real handler. Input that fails validation comes back as
 * an error result, as an engine would report it to the model.
 */
export async function fakeMcpCall(
  request: AgentRunRequest,
  tool: string,
  input: unknown,
): Promise<{ denied?: Denial; result?: AgentToolResult }> {
  for (const server of request.toolServers ?? []) {
    const def = server.tools.find((t) => t.name === tool);
    if (def === undefined) continue;
    const name = mcpToolName(server.name, def.name);
    const { denied } = await fakeToolCalls(request, [{ tool: name, input }]);
    if (denied[0] !== undefined) return { denied: denied[0] };
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
      return { result: { text: "Invalid input: expected an object", isError: true } };
    }
    const raw = input as Record<string, unknown>;
    const parsed: Record<string, unknown> = {};
    const problems: string[] = [];
    for (const [key, schema] of Object.entries(def.inputShape)) {
      const field = schema.safeParse(raw[key]);
      if (field.success) {
        if (field.data !== undefined) parsed[key] = field.data;
      } else {
        problems.push(`${key}: ${field.error.issues.map((i) => i.message).join(", ")}`);
      }
    }
    if (problems.length > 0) {
      return { result: { text: `Invalid input: ${problems.join("; ")}`, isError: true } };
    }
    return { result: await def.handler(parsed) };
  }
  throw new Error(`The request has no tool server tool named ${tool}`);
}

/**
 * The scripted engine (`APPTORIA_AGENT_RUNNER=fake`): every capability, no key, any model. As a
 * catalog it answers for every provider, so tests can pass a fake runner where the orchestrator
 * expects an `EngineCatalog`.
 */
export const FAKE_ENGINE: EngineDescriptor = {
  provider: "fake",
  capabilities: ALL_CAPABILITIES,
  validate: () => [],
};

/** Scripted `AgentRunner` for tests and key-free dry runs (design section 4.4). */
export class FakeAgentRunner implements AgentEngine, EngineCatalog {
  readonly descriptor = FAKE_ENGINE;
  readonly requests: AgentRunRequest[] = [];
  private readonly handlers: FakeHandlers;
  private readonly defaultCostUsd: number;
  private readonly calls = new Map<string, number>();

  constructor(options: FakeAgentRunnerOptions) {
    this.handlers = options.handlers;
    this.defaultCostUsd = options.defaultCostUsd ?? 0.01;
  }

  /** The `callIndex` the next call with this handler key gets (milestone 8 item 18). */
  nextCallIndex(key: string): number {
    return this.calls.get(key) ?? 0;
  }

  /** Uses up the next scripted call of a key without running it (milestone 8 item 18). */
  skipCall(key: string): void {
    this.calls.set(key, this.nextCallIndex(key) + 1);
  }

  describe(_provider: string): EngineDescriptor {
    return FAKE_ENGINE;
  }

  providers(): string[] {
    return [FAKE_ENGINE.provider];
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    this.requests.push(request);
    const specific = request.mode ? `${request.machine}:${request.mode}` : undefined;
    // Milestone 8 item 29: the answer interpretation runs on whichever machine is cheapest, so a
    // handler or script entry under the plain key `answer` answers it on any machine.
    const key =
      specific && specific in this.handlers
        ? specific
        : request.mode === "answer" && "answer" in this.handlers
          ? "answer"
          : request.machine;
    const entry = this.handlers[key];
    if (!entry) {
      throw new Error(`FakeAgentRunner has no handler for ${specific ?? request.machine}`);
    }
    const callIndex = this.calls.get(key) ?? 0;
    this.calls.set(key, callIndex + 1);
    let handler: FakeHandler;
    if (Array.isArray(entry)) {
      const next = entry[callIndex];
      if (!next) {
        throw new Error(
          `FakeAgentRunner handler ${key} has ${entry.length} scripted calls, call ${callIndex + 1} was not scripted`,
        );
      }
      handler = next;
    } else {
      handler = entry;
    }
    const denials: Denial[] = [];
    recordedDenials.set(request, denials);
    let partial: FakeResult;
    try {
      partial = await handler(request, callIndex);
    } finally {
      recordedDenials.delete(request);
    }
    return {
      outcome: "success",
      costUsd: this.defaultCostUsd,
      tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
      requestedModel: request.model,
      modelsUsed: [request.model],
      durationMs: 1,
      numTurns: 1,
      errors: [],
      ...partial,
      deniedToolCalls: partial.deniedToolCalls ?? denials,
    };
  }

  /** Builds a runner from the JSON script format (`APPTORIA_FAKE_SCRIPT`). */
  static fromScriptFile(path: string, options: { defaultCostUsd?: number } = {}): FakeAgentRunner {
    let script: unknown;
    try {
      script = JSON.parse(readFileSync(path, "utf8"));
    } catch (error) {
      throw new Error(
        `Cannot read the fake runner script ${path}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return FakeAgentRunner.fromScript(script, options);
  }

  /** Builds a runner from an already parsed script object. */
  static fromScript(script: unknown, options: { defaultCostUsd?: number } = {}): FakeAgentRunner {
    if (typeof script !== "object" || script === null || Array.isArray(script)) {
      throw new Error("The fake runner script must be a JSON object");
    }
    const handlers: FakeHandlers = {};
    for (const [key, value] of Object.entries(script)) {
      if (!SCRIPT_KEYS.includes(key)) {
        throw new Error(
          `Unknown key ${JSON.stringify(key)} in the fake runner script (allowed: ${SCRIPT_KEYS.join(", ")})`,
        );
      }
      if (!Array.isArray(value)) throw new Error(`Fake runner script key ${key} must be an array`);
      handlers[key] =
        key === "builder"
          ? value.map((step, i) => builderHandler(parseBuilderStep(step, i)))
          : value.map((output) => () => ({ structuredOutput: output }));
    }
    const runner = new FakeAgentRunner({
      handlers,
      ...(options.defaultCostUsd !== undefined ? { defaultCostUsd: options.defaultCostUsd } : {}),
    });
    const record = script as Record<string, unknown>;
    if (!("supervisor:light" in record)) {
      handlers["supervisor:light"] = lightFromFullScript(runner, record);
    }
    if (!("supervisor:adjust" in record)) handlers["supervisor:adjust"] = () => FULL_REPLAN;
    return runner;
  }
}

/**
 * The answer of a script without `supervisor:adjust` entries (milestone 8 item 20): the feedback
 * needs the full plan step, so a script written before the adjust drives the same steps.
 */
export const FULL_REPLAN: FakeResult = {
  structuredOutput: {
    needsFullReplan: true,
    reason: "The fake script has no adjust entry; the full plan step runs.",
    newIncrements: [],
    newCriteria: [],
    editedIncrements: [],
    affectedFiles: [],
    captures: [],
  },
};

/**
 * The light answer of a script without `supervisor:light` entries (milestone 8 item 18): the
 * next `supervisor:analyze` and `supervisor:plan` entries, nested. They are used up only when
 * the light answer stands (no fallback reason), so a script written for the full path drives the
 * same steps either way. Without both entries the call fails and the full path runs.
 */
function lightFromFullScript(
  runner: FakeAgentRunner,
  script: Record<string, unknown>,
): FakeHandler {
  const analyses = Array.isArray(script["supervisor:analyze"]) ? script["supervisor:analyze"] : [];
  const plans = Array.isArray(script["supervisor:plan"]) ? script["supervisor:plan"] : [];
  return () => {
    const analysis: unknown = analyses[runner.nextCallIndex("supervisor:analyze")];
    const plan: unknown = plans[runner.nextCallIndex("supervisor:plan")];
    if (analysis === undefined || plan === undefined) {
      return {
        outcome: "error",
        errors: ["the fake script has no analyze and plan entries for a light answer"],
        cause: "unknown",
        costUsd: 0,
      };
    }
    const output = { analysis, plan };
    const parsed = SupervisorLightOutputSchema.safeParse(output);
    if (parsed.success && lightFallbackReasons(parsed.data).length === 0) {
      runner.skipCall("supervisor:analyze");
      runner.skipCall("supervisor:plan");
    }
    return { structuredOutput: output };
  };
}

const SCRIPT_KEYS = [
  "normalizer",
  "supervisor:analyze",
  "supervisor:plan",
  "builder",
  "securityReviewer",
  "uxReviewer",
  "uiReviewer",
  "codeReviewer",
  "approver",
  "supervisor:scope",
  // Milestone 8 item 12: an entry is the wire output of a plan refresh at build start.
  "supervisor:refresh",
  // Milestone 8 item 18: an entry is the wire output of the light analysis and plan. Without the
  // key, the next analyze and plan entries answer a light call.
  "supervisor:light",
  // Milestone 8 item 20: an entry is the wire output of a bounded adjust for preview feedback.
  // Without the key, an adjust asks for the full plan step.
  "supervisor:adjust",
  "riskClassifier",
  // Milestone 5 design 4.4: an entry is the wire output of the brain writer.
  "brainWriter",
  // Milestone 6 design 8.4: an entry is the wire output of the "what to test" note.
  "previewNote",
  // Milestone 8 item 29: an entry is the wire output of the answer interpretation.
  "answer",
];

type BuilderStep = {
  files: Record<string, string>;
  /**
   * Text added at the end of each file (created when missing), after `files` are written. A
   * `{{taskId}}` in the text is replaced by the task id, and `{{taskNumber}}` by its digits
   * (`0001`), so one script gives each task its own line (milestone 7 turns smoke). Product
   * files use `{{taskNumber}}`: a task id in an added line fails verification (milestone 8 item 26).
   */
  append?: Record<string, string>;
  /** The commit message; `{{taskId}}` is replaced by the task id. */
  commit?: string;
  output?: unknown;
  /** Waits this long before writing, to simulate a long step (runner crash tests). */
  delayMs?: number;
  /** Tool calls run through the guard before the files are written; denials are reported. */
  toolCalls?: FakeToolCall[];
};

function parseBuilderStep(step: unknown, index: number): BuilderStep {
  const where = `builder[${index}]`;
  if (typeof step !== "object" || step === null || Array.isArray(step)) {
    throw new Error(`${where} must be an object`);
  }
  const record = step as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!["files", "append", "commit", "output", "delayMs", "toolCalls"].includes(key)) {
      throw new Error(`${where} has unknown key ${JSON.stringify(key)}`);
    }
  }
  const files: Record<string, string> = {};
  if (record.files !== undefined) {
    if (typeof record.files !== "object" || record.files === null || Array.isArray(record.files)) {
      throw new Error(`${where}.files must be an object of path to content`);
    }
    for (const [rel, content] of Object.entries(record.files)) {
      if (typeof content !== "string") throw new Error(`${where}.files[${rel}] must be a string`);
      files[rel] = content;
    }
  }
  const append: Record<string, string> = {};
  if (record.append !== undefined) {
    if (
      typeof record.append !== "object" ||
      record.append === null ||
      Array.isArray(record.append)
    ) {
      throw new Error(`${where}.append must be an object of path to text`);
    }
    for (const [rel, text] of Object.entries(record.append)) {
      if (typeof text !== "string") throw new Error(`${where}.append[${rel}] must be a string`);
      append[rel] = text;
    }
  }
  if (record.commit !== undefined && typeof record.commit !== "string") {
    throw new Error(`${where}.commit must be a string`);
  }
  const delay = record.delayMs;
  if (delay !== undefined && (typeof delay !== "number" || !Number.isFinite(delay) || delay < 0)) {
    throw new Error(`${where}.delayMs must be a number of milliseconds`);
  }
  const calls = record.toolCalls;
  if (
    calls !== undefined &&
    (!Array.isArray(calls) ||
      calls.some(
        (c) =>
          typeof c !== "object" ||
          c === null ||
          typeof (c as { tool?: unknown }).tool !== "string" ||
          !("input" in c),
      ))
  ) {
    throw new Error(`${where}.toolCalls must be a list of { "tool": "<name>", "input": {...} }`);
  }
  return {
    files,
    ...(record.append !== undefined ? { append } : {}),
    ...(Array.isArray(calls) ? { toolCalls: calls as FakeToolCall[] } : {}),
    ...(typeof delay === "number" ? { delayMs: delay } : {}),
    ...(typeof record.commit === "string" ? { commit: record.commit } : {}),
    ...("output" in record ? { output: record.output } : {}),
  };
}

function insideCwd(cwd: string, rel: string): string {
  if (isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) {
    throw new Error(`Fake builder file path must be relative: ${rel}`);
  }
  const root = resolve(cwd);
  const abs = resolve(root, rel);
  const back = relative(root, abs);
  if (back === "" || back === ".." || back.startsWith(`..${sep}`) || isAbsolute(back)) {
    throw new Error(`Fake builder file path escapes the workspace: ${rel}`);
  }
  return abs;
}

function builderHandler(step: BuilderStep): FakeHandler {
  return async (request) => {
    if (step.delayMs) await new Promise((resolve) => setTimeout(resolve, step.delayMs));
    if (step.toolCalls) await fakeToolCalls(request, step.toolCalls);
    const writes = Object.entries(step.files).map(
      ([rel, content]) => [insideCwd(request.cwd, rel), content] as const,
    );
    for (const [abs, content] of writes) {
      await mkdir(dirname(abs), { recursive: true });
      await writeFile(abs, content, "utf8");
    }
    const withId = (text: string) =>
      text
        .replaceAll("{{taskId}}", request.taskId)
        .replaceAll("{{taskNumber}}", request.taskId.replace(/^T-/, ""));
    for (const [rel, text] of Object.entries(step.append ?? {})) {
      const abs = insideCwd(request.cwd, rel);
      await mkdir(dirname(abs), { recursive: true });
      await appendFile(abs, withId(text), "utf8");
    }
    if (step.commit !== undefined) {
      const env = request.env ?? {};
      await git(["add", "-A"], { cwd: request.cwd, env });
      await git(["commit", "-m", withId(step.commit)], { cwd: request.cwd, env });
    }
    return "output" in step ? { structuredOutput: step.output } : {};
  };
}
