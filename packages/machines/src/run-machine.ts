import type {
  AgentRunner,
  AgentRunRequest,
  AgentRunResult,
  AgentSystemPrompt,
  AgentToolServer,
  FactoryConfig,
  FailureCause,
  Fallback,
  Machine,
  Step,
  StepMeta,
  StepResult,
  Task,
  ToolGuard,
} from "@apptoria/core";
import { NON_RETRYABLE } from "@apptoria/core";
import { z } from "zod";
import { applyFormatLimits, type FormatLimit, type TrimmedField } from "./limits.js";

export type MachineContext = {
  runner: AgentRunner;
  config: FactoryConfig;
  task: Task;
  /** Task budget left before this step. */
  remainingBudgetUsd: number;
  now?: () => Date;
  /** Transcript sink. */
  onMessage?: (line: string) => void;
  /** Exactly one engine run, no retry of any kind (the step failed the same way before). */
  probe?: boolean;
};

export type MachineCall<T> = {
  machine: Machine;
  mode?: string;
  step: Step;
  round?: number;
  incrementId?: string;
  systemPrompt: AgentSystemPrompt;
  prompt: string;
  promptVersion: string;
  cwd: string;
  additionalDirectories?: string[];
  tools: string[];
  /** In-process tool servers (the brain tools), passed through to the engine. */
  toolServers?: AgentToolServer[];
  guard: ToolGuard;
  /** Plain schema used for `z.toJSONSchema`, sent to the runner as `outputSchema`. */
  wireSchema: z.ZodType;
  /** Authoritative parse of `structuredOutput`. */
  schema: z.ZodType<T>;
  /** Semantic checks after zod. An empty list means valid. */
  validate?: (output: T) => Promise<string[]> | string[];
  env?: Record<string, string>;
  /**
   * Format limits (milestone 8 item 21): fields over their limit are trimmed before the schema
   * check and reported in `trimmed`, never rejected.
   */
  limits?: readonly FormatLimit[];
  /** The engine stops every process the agent started when the session ends (milestone 8 item 22). */
  stopProcessesOnEnd?: boolean;
};

export type MachineResult<T> =
  | {
      ok: true;
      output: T;
      metas: StepMeta[];
      costUsd: number;
      /** Fields trimmed to their format limit (milestone 8 item 21). */
      trimmed?: TrimmedField[];
    }
  | {
      ok: false;
      reason: StepResult | "validation";
      errors: string[];
      /** Why the last attempt failed. */
      cause: FailureCause;
      metas: StepMeta[];
      costUsd: number;
      /**
       * Milestone 8 item 34: an engine run ended without success although its agent had
       * produced a valid result.
       */
      validResultSeen?: true;
    };

/** Below this the step does not start (design section 5.5). */
export const MIN_BUDGET_USD = 0.01;
/** Attempts per step for invalid output or failed validation. */
const MAX_INVALID_ATTEMPTS = 2;
/** Engine runs per step, in any combination of retries and the fallback rerun. */
export const MAX_RUNS_PER_STEP = 3;
/** Denied tools recorded per StepMeta. */
const MAX_DENIED_IN_META = 20;

export const RETRY_HEADING = "## Your previous answer was rejected";

export function withRetryFeedback(prompt: string, errors: string[]): string {
  return [
    prompt,
    "",
    RETRY_HEADING,
    "",
    "The factory rejected your previous structured result for the reasons below. Fix every one of them and return the complete result again, not only the changed parts.",
    "",
    ...errors.map((e) => `- ${e}`),
  ].join("\n");
}

export function formatZodIssues(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const path = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
    return `${path}: ${issue.message}`;
  });
}

function errorResult(model: string, message: string): AgentRunResult {
  return {
    outcome: "error",
    costUsd: 0,
    tokens: { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 },
    requestedModel: model,
    modelsUsed: [],
    durationMs: 0,
    numTurns: 0,
    deniedToolCalls: [],
    errors: [message],
  };
}

/**
 * The JSON Schema sent to the engine. Draft 7 is the widest-supported dialect for engines that
 * validate the schema locally before the first call.
 */
export function wireJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: "draft-7" }) as Record<string, unknown>;
}

type Attempt =
  | { kind: "ok"; output: unknown; trimmed: TrimmedField[] }
  | { kind: "invalid"; reason: "invalid_output" | "validation"; errors: string[] }
  | { kind: "failed"; reason: Exclude<StepResult, "success" | "invalid_output">; errors: string[] };

/**
 * Runs one agent step: builds the request from the factory config, validates the structured
 * output with zod and the call's semantic checks, and applies the retry rule of milestone 2
 * design 5.3: a step is retried only when a retry can change the result. Returns one StepMeta
 * per attempt.
 */
export async function runMachine<T>(
  ctx: MachineContext,
  call: MachineCall<T>,
): Promise<MachineResult<T>> {
  const now = ctx.now ?? (() => new Date());
  const machineConfig = ctx.config.machines[call.machine];
  const primary = { provider: machineConfig.provider, model: machineConfig.model };
  const fallbackRef = machineConfig.fallback;
  const outputSchema = wireJsonSchema(call.wireSchema);
  const metas: StepMeta[] = [];
  let spent = 0;
  let invalidAttempts = 0;
  let errorRetried = false;
  let onFallback = false;
  let feedback: string[] | undefined;
  let validResultLost = false;

  const fail = (
    reason: StepResult | "validation",
    errors: string[],
    cause: FailureCause,
  ): MachineResult<T> => ({
    ok: false,
    reason,
    errors,
    cause,
    metas,
    costUsd: spent,
    ...(validResultLost ? { validResultSeen: true as const } : {}),
  });

  for (;;) {
    const remaining = ctx.remainingBudgetUsd - spent;
    if (remaining < MIN_BUDGET_USD) {
      return fail(
        "budget_exceeded",
        [`Budget exhausted: $${Math.max(0, remaining).toFixed(2)} left for this task`],
        metas.at(-1)?.cause ?? "unknown",
      );
    }
    const engine = onFallback && fallbackRef ? fallbackRef : primary;
    const { provider, model } = engine;
    const request: AgentRunRequest = {
      machine: call.machine,
      ...(call.mode !== undefined ? { mode: call.mode } : {}),
      tenantId: ctx.task.tenantId,
      projectId: ctx.task.projectId,
      taskId: ctx.task.id,
      provider,
      model,
      // The engine falls back on its own only within one provider; across providers the
      // rerun below does it.
      ...(!onFallback && fallbackRef && fallbackRef.provider === primary.provider
        ? { fallbackModel: fallbackRef.model }
        : {}),
      ...(machineConfig.effort !== undefined ? { effort: machineConfig.effort } : {}),
      maxBudgetUsd: Math.min(machineConfig.maxBudgetUsd, remaining),
      ...(machineConfig.maxTurns !== undefined ? { maxTurns: machineConfig.maxTurns } : {}),
      systemPrompt: call.systemPrompt,
      prompt: feedback ? withRetryFeedback(call.prompt, feedback) : call.prompt,
      cwd: call.cwd,
      ...(call.additionalDirectories !== undefined
        ? { additionalDirectories: call.additionalDirectories }
        : {}),
      tools: call.tools,
      ...(call.toolServers !== undefined ? { toolServers: call.toolServers } : {}),
      guard: call.guard,
      outputSchema,
      ...(call.env !== undefined ? { env: call.env } : {}),
      ...(call.stopProcessesOnEnd ? { stopProcessesOnEnd: true } : {}),
      ...(ctx.onMessage !== undefined ? { onMessage: ctx.onMessage } : {}),
    };

    const startedAt = now();
    let result: AgentRunResult;
    try {
      result = await ctx.runner.run(request);
    } catch (err) {
      result = errorResult(model, err instanceof Error ? err.message : String(err));
    }
    const finishedAt = now();
    spent += result.costUsd;
    if (result.validResultSeen === true && result.outcome !== "success") validResultLost = true;

    const attempt = await evaluate(call, result);
    const fallback: Fallback | undefined =
      result.fallback ??
      (onFallback && fallbackRef
        ? { from: primary.model, to: fallbackRef.model, reason: "refusal" }
        : undefined);
    const errors = attempt.kind === "ok" ? [] : attempt.errors;
    const cause = attempt.kind === "ok" ? undefined : causeOf(attempt, result);
    const denied = result.deniedToolCalls
      .slice(0, MAX_DENIED_IN_META)
      .map((d) => ({ tool: d.tool, ruleId: d.ruleId }));
    metas.push({
      schemaVersion: 1,
      taskId: ctx.task.id,
      tenantId: ctx.task.tenantId,
      projectId: ctx.task.projectId,
      step: call.step,
      machine: call.machine,
      ...(call.mode !== undefined ? { mode: call.mode } : {}),
      ...(call.round !== undefined ? { round: call.round } : {}),
      ...(call.incrementId !== undefined ? { incrementId: call.incrementId } : {}),
      attempt: metas.length + 1,
      provider,
      model,
      modelsUsed: result.modelsUsed,
      ...(fallback !== undefined ? { fallback } : {}),
      promptVersion: call.promptVersion,
      startedAt: startedAt.toISOString(),
      finishedAt: finishedAt.toISOString(),
      durationMs: Math.max(0, Math.round(result.durationMs)),
      tokens: result.tokens,
      costUsd: result.costUsd,
      numTurns: result.numTurns,
      result:
        attempt.kind === "ok"
          ? "success"
          : attempt.kind === "invalid"
            ? "invalid_output"
            : attempt.reason,
      ...(errors.length > 0 ? { error: errors.join("; ") } : {}),
      deniedToolCalls: result.deniedToolCalls.length,
      ...(cause !== undefined ? { cause } : {}),
      ...(denied.length > 0 ? { denied } : {}),
    });

    if (attempt.kind === "ok") {
      return {
        ok: true,
        output: attempt.output as T,
        metas,
        costUsd: spent,
        ...(attempt.trimmed.length > 0 ? { trimmed: attempt.trimmed } : {}),
      };
    }
    const failCause = cause ?? "unknown";
    // Probe mode, a cause no retry can fix, or the run limit: stop here.
    if (ctx.probe || NON_RETRYABLE.has(failCause) || metas.length >= MAX_RUNS_PER_STEP) {
      return fail(attempt.reason, attempt.errors, failCause);
    }
    if (attempt.kind === "invalid") {
      invalidAttempts += 1;
      if (invalidAttempts >= MAX_INVALID_ATTEMPTS) {
        return fail(attempt.reason, attempt.errors, failCause);
      }
      feedback = attempt.errors;
      continue;
    }
    // A refusal reruns once on the configured fallback, which may be another provider: the
    // runner is an engine catalog that routes by `request.provider`.
    if (attempt.reason === "refusal" && !onFallback && fallbackRef) {
      onFallback = true;
      continue;
    }
    if (attempt.reason === "error" && !errorRetried) {
      errorRetried = true;
      continue;
    }
    return fail(attempt.reason, attempt.errors, failCause);
  }
}

/**
 * The cause of a failed attempt. The adapter's cause wins; a rejected answer without one is the
 * model's output, anything else without one (for example a runner that threw) is unknown.
 */
function causeOf(attempt: Exclude<Attempt, { kind: "ok" }>, result: AgentRunResult): FailureCause {
  if (attempt.kind === "invalid" && result.outcome === "success") return "model_output";
  return result.cause ?? (attempt.kind === "invalid" ? "model_output" : "unknown");
}

async function evaluate<T>(call: MachineCall<T>, result: AgentRunResult): Promise<Attempt> {
  switch (result.outcome) {
    case "success": {
      const limited = applyFormatLimits(result.structuredOutput, call.limits ?? []);
      const parsed = call.schema.safeParse(limited.value);
      if (!parsed.success) {
        return { kind: "invalid", reason: "invalid_output", errors: formatZodIssues(parsed.error) };
      }
      let errors: string[];
      try {
        errors = call.validate ? await call.validate(parsed.data) : [];
      } catch (err) {
        errors = [`validation failed: ${err instanceof Error ? err.message : String(err)}`];
      }
      if (errors.length > 0) return { kind: "invalid", reason: "validation", errors };
      return { kind: "ok", output: parsed.data, trimmed: limited.trimmed };
    }
    case "invalid_output":
      return {
        kind: "invalid",
        reason: "invalid_output",
        errors: withDefault(result.errors, "the result did not match the output schema"),
      };
    case "refusal":
      return { kind: "failed", reason: "refusal", errors: withDefault(result.errors, "refused") };
    case "budget_exceeded":
      return {
        kind: "failed",
        reason: "budget_exceeded",
        errors: withDefault(result.errors, "the step budget was exhausted"),
      };
    case "max_turns":
      return {
        kind: "failed",
        reason: "max_turns",
        errors: withDefault(result.errors, "the turn limit was reached"),
      };
    default:
      return { kind: "failed", reason: "error", errors: withDefault(result.errors, "agent error") };
  }
}

function withDefault(errors: string[], fallback: string): string[] {
  return errors.length > 0 ? errors : [fallback];
}
