import {
  type OperatorAcceptedFinding,
  type OperatorInstruction,
  OperatorInstructionSchema,
  parseOperatorInstructions,
  readOperatorAccepted,
  type TaskState,
} from "@apptoria/core";
import type { OperatorDecisionView } from "@apptoria/machines";
import type { Ctx } from "./context.js";
import { paths } from "./handlers/paths.js";
import { readRunState } from "./run-state.js";

/** Milestone 8 design items 3 to 5: what the Operator decided for one task. */

/** Every finding the Operator accepted in the task, oldest first. */
export function readAccepted(ctx: Ctx): Promise<OperatorAcceptedFinding[]> {
  return readOperatorAccepted(ctx.d.runLog, ctx.ref);
}

/** Every instruction the Operator recorded for the task, oldest first. */
export async function readInstructions(ctx: Ctx): Promise<OperatorInstruction[]> {
  const text = await ctx.d.runLog.readText(ctx.ref, paths.operatorInstructions).catch(() => "");
  return parseOperatorInstructions(text);
}

/** The newest verdict round on disk, from the run state's review round down. */
async function newestVerdictRound(ctx: Ctx, from: number): Promise<number | undefined> {
  for (let n = from; n >= 1; n--) {
    if ((await ctx.d.runLog.readJson(ctx.ref, paths.verdict(n))) !== undefined) return n;
  }
  return undefined;
}

/** Appends one instruction to `operator-instructions.jsonl` (design item 3). */
export async function recordInstruction(
  ctx: Ctx,
  input: { text: string; by: string; from?: TaskState },
): Promise<OperatorInstruction> {
  const state = await readRunState(ctx.d.runLog, ctx.ref);
  const afterVerdict = await newestVerdictRound(ctx, state?.reviewRound ?? 1);
  const record = OperatorInstructionSchema.parse({
    schemaVersion: 1,
    at: ctx.d.now().toISOString(),
    by: input.by,
    text: input.text,
    ...(input.from !== undefined ? { from: input.from } : {}),
    ...(afterVerdict !== undefined ? { afterVerdict } : {}),
  });
  await ctx.d.runLog.appendLine(ctx.ref, paths.operatorInstructions, JSON.stringify(record));
  return record;
}

/**
 * The "Operator decisions" the reviewers and the approver see (design item 3): every recorded
 * instruction, oldest first. A task that predates the record shows its last instruction from
 * `run.json`, without a date.
 */
export async function operatorDecisionViews(ctx: Ctx): Promise<OperatorDecisionView[]> {
  const records = await readInstructions(ctx);
  if (records.length > 0) return records.map((r) => ({ at: r.at, text: r.text }));
  const state = await readRunState(ctx.d.runLog, ctx.ref);
  const text = state?.operatorInstructions?.trim();
  return text ? [{ at: "date unknown", text }] : [];
}
