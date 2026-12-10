import {
  type AgentRunResult,
  classifyFailureRecord,
  type FailureCause,
  type FailureHistory,
  type FailureKind,
  type FailureRecord,
  FailureRecordSchema,
  type FailureStore,
  failureSignature,
  learningSettings,
  type Machine,
  type StepResult,
  scrubFailureText,
} from "@apptoria/core";
import type { Ctx } from "../context.js";
import { event } from "../context.js";
import { readRunState } from "../run-state.js";
import { scrubRefusedCall } from "./recheck.js";

/** The run folder file with one failure record per line (milestone 5 design 3.2). */
export const FAILURES_FILE = "failures.jsonl";

type Denial = Pick<AgentRunResult["deniedToolCalls"][number], "tool" | "ruleId">;

/** What a call site knows about a failure (milestone 5 design 5.1). */
export type FailureInput = {
  kind: FailureKind;
  step?: string;
  machine?: Machine;
  /** step_failed only. */
  cause?: FailureCause;
  /** step_failed only. */
  result?: StepResult;
  /** Refused tool calls behind the record; grouped by tool and rule here. */
  denied?: readonly Denial[];
  /** The grouping text of the signature: a reason or first error. Paths and digits are removed. */
  reason: string;
  /** The text of the summary, when it is not `reason`. Scrubbed (design 5.4). */
  summary?: string;
  /**
   * preview_failed: the `PREVIEW_FAILURE_REASONS` value (milestone 6 design 3.5). Other kinds: a
   * `FACTORY_DEFECT_CODES` value (milestone 8 item 34).
   */
  code?: string;
  /** Milestone 8 item 34: what the failed step cost. */
  costUsd?: number;
  /** Milestone 8 item 34, tool_denied only: the refused call, already scrubbed. */
  call?: { tool: string; input: string };
};

/** Refused tool calls grouped by tool and rule, in order of first appearance, at most 20. */
export function groupDenials(
  denials: readonly Denial[],
): { tool: string; ruleId: string; count: number }[] {
  const groups = new Map<string, { tool: string; ruleId: string; count: number }>();
  for (const d of denials) {
    const key = `${d.tool}\u0000${d.ruleId}`;
    const group = groups.get(key);
    if (group) group.count += 1;
    else groups.set(key, { tool: d.tool, ruleId: d.ruleId, count: 1 });
  }
  return [...groups.values()].slice(0, 20);
}

/** Absolute prefixes replaced by `<root>` in keys and summaries. */
export function failureRoots(ctx: Ctx): string[] {
  const env = ctx.d.env;
  return [env.worktreesDir, env.projectsDir, env.runsDir, env.home, ctx.d.factoryBrainDir];
}

/**
 * What happened before a record of `signature` (design 5.2), from the store. With
 * `stored: false` the record is not in the store yet and is counted on top, so the counts
 * always include it.
 */
export async function failureHistory(
  store: FailureStore,
  record: Pick<FailureRecord, "tenantId" | "projectId" | "taskId" | "signature">,
  options: { stored: boolean },
): Promise<FailureHistory> {
  const counts = await store.countBySignature(record.tenantId, record.signature);
  const inProduct = (await store.list(record.tenantId, { projectId: record.projectId })).filter(
    (r) => r.signature === record.signature,
  );
  const extra = options.stored ? 0 : 1;
  const taskKnown = inProduct.some((r) => r.taskId === record.taskId);
  const lessons = inProduct.filter((r) => r.lessonPath !== undefined).map((r) => r.at);
  const lessonAt = [...lessons].sort().at(-1);
  return {
    tasksWithSignature: counts.tasks + (options.stored || taskKnown ? 0 : 1),
    recordsInProduct: inProduct.length + extra,
    lessonExists: lessonAt !== undefined,
    recordsAfterLesson:
      lessonAt === undefined ? 0 : inProduct.filter((r) => r.at > lessonAt).length + extra,
  };
}

async function indexNotice(ctx: Ctx, error: unknown): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  await event(ctx, { type: "notice", note: `Failure index not updated: ${message}` }).catch(
    () => undefined,
  );
}

/** Signatures already in this task's `failures.jsonl`, and the number of lines. */
async function readTaskFile(ctx: Ctx): Promise<{ lines: number; signatures: Set<string> }> {
  const text = (await ctx.d.runLog.readText(ctx.ref, FAILURES_FILE)) ?? "";
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  const signatures = new Set<string>();
  for (const line of lines) {
    try {
      const parsed = FailureRecordSchema.safeParse(JSON.parse(line));
      if (parsed.success) signatures.add(parsed.data.signature);
    } catch {
      // A torn line still counts for the numbering.
    }
  }
  return { lines: lines.length, signatures };
}

/**
 * The one writer of failure records (milestone 5 design 5.1): appends one line to
 * `failures.jsonl` and records it in the failure store. Called when the failure happens, so a
 * task that ends blocked or cancelled still leaves its records. The class is set by code from
 * the store's history (design 5.2). The first record of a new defect signature sends one warn
 * notice (5.3). A store error becomes one notice and never fails the step.
 */
export async function recordFailure(ctx: Ctx, input: FailureInput): Promise<FailureRecord> {
  const { task } = ctx;
  const roots = failureRoots(ctx);
  const denied = groupDenials(input.denied ?? []);
  const first = denied[0];
  const signature = failureSignature({
    kind: input.kind,
    ...(input.machine !== undefined ? { machine: input.machine } : {}),
    ...(input.step !== undefined ? { step: input.step } : {}),
    ...(input.kind === "tool_denied" && first ? { tool: first.tool, ruleId: first.ruleId } : {}),
    ...(input.cause !== undefined ? { cause: input.cause } : {}),
    reason: input.reason,
    roots,
  });
  const fileState = await readTaskFile(ctx);
  const store = ctx.d.failures;
  let history: FailureHistory | undefined;
  let seenBefore = fileState.signatures.has(signature);
  if (store) {
    try {
      const base = {
        tenantId: task.tenantId,
        projectId: task.projectId,
        taskId: task.id,
        signature,
      };
      history = await failureHistory(store, base, { stored: false });
      if (!seenBefore)
        seenBefore = (await store.countBySignature(task.tenantId, signature)).records > 0;
    } catch (error) {
      await indexNotice(ctx, error);
    }
  }
  const settings = learningSettings(ctx.d.config);
  const classified = classifyFailureRecord(
    {
      kind: input.kind,
      cause: input.cause,
      result: input.result,
      denied,
      ...(input.code !== undefined ? { code: input.code } : {}),
    },
    history,
    { defectRepeatTasks: settings.defectRepeatTasks },
  );
  const record = FailureRecordSchema.parse({
    schemaVersion: 1,
    id: `${task.id}#${fileState.lines + 1}`,
    taskId: task.id,
    tenantId: task.tenantId,
    projectId: task.projectId,
    at: ctx.d.now().toISOString(),
    kind: input.kind,
    ...(input.step !== undefined ? { step: input.step } : {}),
    ...(input.machine !== undefined ? { machine: input.machine } : {}),
    ...(input.cause !== undefined ? { cause: input.cause } : {}),
    ...(input.result !== undefined ? { result: input.result } : {}),
    denied,
    ...(input.code !== undefined ? { code: input.code } : {}),
    ...(input.costUsd !== undefined ? { costUsd: Math.max(0, input.costUsd) } : {}),
    ...(input.call !== undefined ? { call: input.call } : {}),
    summary: scrubFailureText(input.summary ?? input.reason, {
      secrets: ctx.d.secrets ?? [],
      roots,
    }),
    signature,
    class: classified.class,
    classRule: classified.rule,
  } satisfies FailureRecord);
  await ctx.d.runLog.appendLine(ctx.ref, FAILURES_FILE, JSON.stringify(record));
  if (store) {
    try {
      await store.record([record]);
    } catch (error) {
      await indexNotice(ctx, error);
    }
  }
  if ((record.class === "defect" || record.class === "factory_defect") && !seenBefore) {
    const message = `Factory defect ${signature}: ${record.summary}. See apptoria failures`;
    await event(ctx, {
      type: "notice",
      note: message,
      data: { failure: record.id, signature, classRule: record.classRule },
    });
    await ctx.d.notifier.notify({ taskId: task.id, level: "warn", message });
  }
  return record;
}

/** One `tool_denied` record per group of (tool, rule, reason key) of a step's refusals (5.1). */
export async function recordDenials(
  ctx: Ctx,
  call: { step: string; machine: Machine },
  denials: readonly AgentRunResult["deniedToolCalls"][number][],
): Promise<void> {
  const roots = failureRoots(ctx);
  // Milestone 8 item 34: the first refused call of each group is kept, scrubbed, so the refusal
  // can be checked again against later tool rules.
  const worktree = (await readRunState(ctx.d.runLog, ctx.ref).catch(() => undefined))?.workspace
    ?.path;
  type Group = {
    tool: string;
    ruleId: string;
    reason: string;
    n: number;
    call?: { tool: string; input: string };
  };
  const groups = new Map<string, Group>();
  for (const d of denials) {
    const key = [
      d.tool,
      d.ruleId,
      failureSignature({ kind: "tool_denied", reason: d.reason, roots }),
    ].join("\u0000");
    const group = groups.get(key);
    if (group) group.n += 1;
    else {
      const kept =
        d.input !== undefined
          ? scrubRefusedCall(d.tool, d.input, {
              ...(worktree !== undefined ? { worktree } : {}),
              secrets: ctx.d.secrets ?? [],
            })
          : undefined;
      groups.set(key, {
        tool: d.tool,
        ruleId: d.ruleId,
        reason: d.reason,
        n: 1,
        ...(kept ? { call: kept } : {}),
      });
    }
  }
  for (const g of groups.values()) {
    await recordFailure(ctx, {
      kind: "tool_denied",
      step: call.step,
      machine: call.machine,
      denied: Array.from({ length: g.n }, () => ({ tool: g.tool, ruleId: g.ruleId })),
      reason: g.reason,
      summary: `${g.tool} refused by ${g.ruleId} (${g.n}x): ${g.reason}`,
      ...(g.call ? { call: g.call } : {}),
    });
  }
}
