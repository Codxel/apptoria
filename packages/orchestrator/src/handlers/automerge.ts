import { decideGate, type MergeDecision, MergeDecisionSchema } from "@apptoria/core";
import { type Ctx, event, loadProject, moveTask } from "../context.js";
import { markTaskPreviewsRemoved } from "../preview/cleanup.js";
import { readProductRisk } from "../risk/assess.js";
import { requireRunState } from "../run-state.js";
import { recordMergeRefused } from "./decision.js";
import { decisionRisk, mergeAndClose } from "./merge.js";
import { paths } from "./paths.js";
import { readVerdict } from "./reviewing.js";
import {
  autoMergeOn,
  buildCheck,
  readGateCheck,
  readinessOf,
  readRisk,
  recordGate,
  riskNote,
  worktreeAt,
} from "./risk.js";
import type { Outcome } from "./types.js";

async function readDecision(ctx: Ctx): Promise<MergeDecision | undefined> {
  const parsed = MergeDecisionSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.decision),
  );
  return parsed.success ? parsed.data : undefined;
}

/** The note of a task the factory merged on its own (milestone 4 design 7.2 step 5). */
export function autoMergedNote(baseBranch: string, shortSha: string): string {
  return `Merged automatically into ${baseBranch} as ${shortSha} (risk low). Nothing was pushed`;
}

/**
 * automerge (milestone 4 design 7.2), re-entrant: checks the gate again (the default branch may
 * have moved, or automatic merge may have been turned off), then merges through `mergeAndClose`
 * as the factory. Anything that stops the merge hands the task to the Operator at `human_review`
 * with the reason; the branch and the worktree are kept. Never pushes.
 */
export async function handleAutomerge(ctx: Ctx): Promise<Outcome> {
  const { d } = ctx;
  const state = await requireRunState(d.runLog, ctx.ref);
  const round = state.reviewRound ?? 1;
  const ws = state.workspace;
  if (!ws) throw new Error(`${ctx.task.id} has no worktree recorded in run.json`);
  const project = await loadProject(ctx);
  const toHuman = async (note: string, level: "info" | "warn") => {
    await moveTask(ctx, "automerge", "human_review", note);
    await d.notifier.notify({ taskId: ctx.task.id, level, message: note });
    return "park" as const;
  };

  const verdict = await readVerdict(ctx, round);
  if (verdict?.decision !== "approve") {
    return toHuman(
      `Not merged automatically: no approval verdict for review round ${round}. Waiting for your review. Branch ${ws.branch}`,
      "warn",
    );
  }

  // A crash after the merge was recorded and before the move: finish the close.
  const previous = await readDecision(ctx);
  if (
    previous?.decision === "auto_merged" &&
    previous.merge !== undefined &&
    previous.headSha === verdict.headSha
  ) {
    await d.host.removeWorkspace(project, ws, {
      deleteBranchIfEmpty: false,
      deleteBranchIfMerged: true,
    });
    await markTaskPreviewsRemoved(ctx, "merged");
    const note = autoMergedNote(previous.merge.baseBranch, previous.merge.mergeSha.slice(0, 12));
    await moveTask(ctx, "automerge", "merged", note);
    await d.notifier.notify({ taskId: ctx.task.id, level: "info", message: note });
    return "continue";
  }

  const risk = await readRisk(ctx);
  if (!risk || risk.headSha !== verdict.headSha) {
    return toHuman(
      `Not merged automatically: no risk classification for the reviewed head. Waiting for your review. Branch ${ws.branch}`,
      "warn",
    );
  }

  // Step 1: the gate again, from fresh facts.
  const headMatches = d.pathExists(ws.path)
    ? await worktreeAt(ctx, ws, verdict.headSha)
    : (await d.host.branchSha(project, ws.branch)) === verdict.headSha;
  const readiness = await readinessOf(ctx, project, verdict.headSha);
  const product = await readProductRisk(d.host, project, ws.baseSha);
  const fresh = decideGate({
    risk,
    headMatches,
    // A rerun after the merge finds the head already in the default branch.
    upToDate: readiness.upToDate || readiness.alreadyMerged,
    autoMerge: autoMergeOn(ctx, product, state),
  });
  const check = buildCheck(ctx, {
    round,
    headSha: verdict.headSha,
    baseBranch: readiness.defaultBranch,
    risk,
    gate: fresh,
  });
  const existing = await readGateCheck(ctx);
  if (check.conclusion !== "success") {
    await recordGate(ctx, check);
    return toHuman(riskNote(risk, check, ws.branch), "info");
  }
  if (existing?.conclusion !== "success" || existing.headSha !== verdict.headSha) {
    await recordGate(ctx, check);
  }

  // Steps 2 and 3: the decision, then the one merge path.
  const decision: MergeDecision = {
    schemaVersion: 1,
    taskId: ctx.task.id,
    decision: "auto_merged",
    decidedBy: "factory",
    role: "factory",
    decidedAt: d.now().toISOString(),
    headSha: verdict.headSha,
    risk: decisionRisk(risk, check),
  };
  const result = await mergeAndClose(ctx, {
    actor: "factory",
    from: "automerge",
    decision,
    mergedNote: autoMergedNote,
  });
  if (result.status === "refused") {
    await recordMergeRefused(ctx, result.reason, result.detail);
    const note = `Automatic merge refused (${result.reason}): ${result.detail}. Nothing was lost: branch ${ws.branch} is intact`;
    await event(ctx, { type: "notice", step: "risk", note, data: { reason: result.reason } });
    return toHuman(note, "warn");
  }
  await d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: autoMergedNote(result.baseBranch, result.mergeSha.slice(0, 12)),
  });
  return "continue";
}
