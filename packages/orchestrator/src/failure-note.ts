import { createHash } from "node:crypto";
import {
  type AgentRunResult,
  type FailureCause,
  factoryDefectCode,
  failureHint,
  type Machine,
  type RunState,
  type Step,
} from "@apptoria/core";
import type { MachineResult } from "@apptoria/machines";
import type { Ctx } from "./context.js";
import { recordFailure } from "./learning/failures.js";
import { updateRunState } from "./run-state.js";

type Denial = AgentRunResult["deniedToolCalls"][number];
type Failed = Extract<MachineResult<unknown>, { ok: false }>;
export type LastFailure = NonNullable<RunState["lastFailure"]>;

/** Longest "step failed" note. */
export const MAX_FAILURE_NOTE = 900;

/** `StructuredOutput x2 (engine_permission), Read x1 (G3)`, in order of first appearance. */
export function denialSummary(denials: readonly Pick<Denial, "tool" | "ruleId">[]): string {
  const counts = new Map<string, { tool: string; ruleId: string; n: number }>();
  for (const d of denials) {
    const key = `${d.tool}\u0000${d.ruleId}`;
    const entry = counts.get(key);
    if (entry) entry.n += 1;
    else counts.set(key, { tool: d.tool, ruleId: d.ruleId, n: 1 });
  }
  return [...counts.values()].map((e) => `${e.tool} x${e.n} (${e.ruleId})`).join(", ");
}

/**
 * Every "step failed" note (design 5.4): `<prefix> (<reason>, cause <cause>): <errors>. Denied
 * tool calls: ... <hint>`, plus the repeat line when the same failure blocked the task before.
 * The errors are shortened so the whole note fits in 900 characters.
 */
export function stepFailureNote(
  prefix: string,
  result: Pick<Failed, "reason" | "errors" | "cause">,
  denials: readonly Pick<Denial, "tool" | "ruleId">[],
  repeat?: Pick<LastFailure, "count" | "costUsd">,
): string {
  const tail: string[] = [];
  if (denials.length > 0) tail.push(`Denied tool calls: ${denialSummary(denials)}.`);
  tail.push(failureHint(result.cause));
  if (repeat && repeat.count >= 2) {
    tail.push(`Same failure ${repeat.count} times ($${repeat.costUsd.toFixed(2)} spent on it).`);
  }
  const head = `${prefix} (${result.reason}, cause ${result.cause}): `;
  const rest = ` ${tail.join(" ")}`;
  const room = Math.max(0, MAX_FAILURE_NOTE - head.length - rest.length - 1);
  let errors = result.errors.join("; ").replace(/[.\s]+$/, "");
  if (errors.length > room) errors = `${errors.slice(0, Math.max(0, room - 3))}...`;
  const note = `${head}${errors}.${rest}`;
  return note.length > MAX_FAILURE_NOTE ? `${note.slice(0, MAX_FAILURE_NOTE - 3)}...` : note;
}

/** sha256 of the first error with digits removed, so costs, counts, and ids do not matter. */
export function failureFingerprint(errors: readonly string[]): string {
  return createHash("sha256")
    .update((errors[0] ?? "").replace(/\d/g, ""))
    .digest("hex");
}

/** The next `lastFailure`: one more of the same failure, or a new one. Pure. */
export function nextLastFailure(
  previous: LastFailure | undefined,
  failure: { step: Step; machine: Machine; cause: FailureCause; errors: string[]; costUsd: number },
): LastFailure {
  const fingerprint = failureFingerprint(failure.errors);
  const same =
    previous !== undefined &&
    previous.step === failure.step &&
    previous.machine === failure.machine &&
    previous.fingerprint === fingerprint;
  return {
    step: failure.step,
    machine: failure.machine,
    cause: failure.cause,
    fingerprint,
    count: same ? previous.count + 1 : 1,
    costUsd: (same ? previous.costUsd : 0) + failure.costUsd,
  };
}

/**
 * Records a step failure that is about to block the task in `run.json` and as a `step_failed`
 * failure record (milestone 5 design 5.1), and returns the note for the block. Call it right
 * before `block` (or where a failed step is reported without a block, as in risk).
 */
export async function recordStepFailure(
  ctx: Ctx,
  prefix: string,
  call: { step: Step; machine: Machine },
  result: Failed,
  denials: readonly Denial[],
): Promise<string> {
  const state = await updateRunState(ctx.d.runLog, ctx.ref, (s) => ({
    ...s,
    lastFailure: nextLastFailure(s.lastFailure, {
      step: call.step,
      machine: call.machine,
      cause: result.cause,
      errors: result.errors,
      costUsd: result.costUsd,
    }),
  }));
  // Milestone 8 item 34: a lost valid result or a plan rejected for a path rule is the factory's.
  const code = factoryDefectCode({
    kind: "step_failed",
    machine: call.machine,
    result: result.reason,
    errors: result.errors,
    ...(result.validResultSeen ? { validResultSeen: true } : {}),
  });
  await recordFailure(ctx, {
    kind: "step_failed",
    step: call.step,
    machine: call.machine,
    cause: result.cause,
    ...(result.reason !== "validation" ? { result: result.reason } : {}),
    ...(code !== undefined ? { code } : {}),
    costUsd: result.costUsd,
    denied: denials,
    reason: result.errors[0] ?? result.reason,
    summary: `${prefix} (${result.reason}, cause ${result.cause}): ${result.errors[0] ?? ""}`,
  });
  return stepFailureNote(prefix, result, denials, state.lastFailure);
}
