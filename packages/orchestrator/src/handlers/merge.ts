import {
  type DecisionRisk,
  gateAllowsMerge,
  type MergeDecision,
  MergeDecisionSchema,
  type Risk,
  type RiskGateCheck,
} from "@apptoria/core";
import { type Ctx, loadProject, moveTask } from "../context.js";
import { requireRunState } from "../run-state.js";
import { paths } from "./paths.js";
import { readGateCheck } from "./risk.js";

export type MergeRefusal = "gate" | "dirty" | "branch_moved" | "conflict";

export type MergeOutcome =
  | { status: "merged" | "already_merged"; baseBranch: string; mergeSha: string }
  | { status: "refused"; reason: MergeRefusal; detail: string };

/** Writes `decision.json` and appends the same record to `decisions.jsonl`. */
export async function recordDecision(ctx: Ctx, decision: MergeDecision): Promise<void> {
  const doc = MergeDecisionSchema.parse(decision);
  await ctx.d.runLog.writeJson(ctx.ref, paths.decision, doc, "internal");
  await ctx.d.runLog.appendLine(ctx.ref, paths.decisions, JSON.stringify(doc));
}

/** The risk summary a decision records (milestone 4 design 3.4). */
export function decisionRisk(risk: Risk, check: RiskGateCheck | undefined): DecisionRisk {
  return {
    final: risk.final,
    rules: risk.rules.level,
    model: risk.model.status === "classified" ? (risk.model.level ?? null) : null,
    modelStatus: risk.model.status,
    gate:
      check !== undefined && check.headSha === risk.headSha ? check.conclusion : "action_required",
  };
}

/**
 * The only merge path (milestone 4 design 7.1), for the factory (`automerge`) and the Operator
 * (`approve`): checks the gate first, records the decision, merges the reviewed head into the
 * default branch with a merge commit, records the merge, removes the worktree and the merged
 * branch, and moves `from -> merged`. A refusal changes nothing but the decision record. Never
 * pushes. A rerun after a crash finds the merge done (`already_merged`) and finishes.
 */
export async function mergeAndClose(
  ctx: Ctx,
  input: {
    actor: "factory" | "operator";
    decision: MergeDecision;
    from: "automerge" | "human_review";
    /** The note of the move to `merged`. */
    mergedNote?: (baseBranch: string, shortSha: string) => string;
  },
): Promise<MergeOutcome> {
  const { d } = ctx;
  const { decision } = input;
  const check = await readGateCheck(ctx);
  const allowed = gateAllowsMerge({
    headSha: decision.headSha,
    actor: input.actor,
    decision,
    ...(check !== undefined ? { check } : {}),
  });
  if (!allowed.allowed) return { status: "refused", reason: "gate", detail: allowed.reason };

  const state = await requireRunState(d.runLog, ctx.ref);
  const ws = state.workspace;
  if (!ws) throw new Error(`${ctx.task.id} has no worktree recorded in run.json`);
  const project = await loadProject(ctx);

  // The decision goes first, so a crash before the merge leaves the record of who decided.
  await recordDecision(ctx, decision);
  const merged = await d.host.merge(project, {
    branch: ws.branch,
    expectedHeadSha: decision.headSha,
    message: `Merge ${ctx.task.id}: ${ctx.task.title}`,
  });
  if (merged.status === "refused") return merged;

  const { defaultBranch } = await d.host.inspect(project);
  await recordDecision(ctx, {
    ...decision,
    merge: { baseBranch: defaultBranch, mergeSha: merged.mergeSha, strategy: "merge_commit" },
  });
  // The worktree and the branch go before the move, so a crash in between leaves the task where
  // it was and a rerun finishes it.
  await d.host.removeWorkspace(project, ws, {
    deleteBranchIfEmpty: false,
    deleteBranchIfMerged: true,
  });
  const short = merged.mergeSha.slice(0, 12);
  const note =
    input.mergedNote?.(defaultBranch, short) ?? `Merged into ${defaultBranch} as ${short}`;
  await moveTask(ctx, input.from, "merged", note);
  return { status: merged.status, baseBranch: defaultBranch, mergeSha: merged.mergeSha };
}
