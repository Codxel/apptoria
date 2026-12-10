import {
  decideGate,
  hasOperatorAcceptedFindings,
  type MergeDecision,
  MergeDecisionSchema,
} from "@apptoria/core";
import { type Ctx, event, loadProject, moveTask } from "../context.js";
import { markTaskPreviewsRemoved } from "../preview/cleanup.js";
import { readProductRisk, riskSettings } from "../risk/assess.js";
import { BOUNDED_MEDIUM_OFF } from "../risk/bounded.js";
import { requireRunState } from "../run-state.js";
import { gateSyncField, mergeUnderLock } from "../sync/carry.js";
import { brainOnlyMove, syncOffReason } from "../sync/sync.js";
import { readTurnProductConfig } from "../turns/enter.js";
import { recordMergeRefused } from "./decision.js";
import { decisionRisk, mergeAndClose } from "./merge.js";
import { paths } from "./paths.js";
import { readVerdict } from "./reviewing.js";
import {
  autoMergeOn,
  buildCheck,
  deferForMergeLock,
  MERGE_BUSY_REASON,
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
export function autoMergedNote(baseBranch: string, shortSha: string, risk = "low"): string {
  return `Merged automatically into ${baseBranch} as ${shortSha} (risk ${risk}). Nothing was pushed`;
}

/**
 * automerge (milestone 4 design 7.2), re-entrant: checks the gate again (the default branch may
 * have moved, or automatic merge may have been turned off), then merges through `mergeAndClose`
 * as the factory, both under the product merge lock (milestone 7 design 6.11). A default branch
 * that moved goes back to `risk` to be synced (6.1); anything else that stops the merge hands the
 * task to the Operator at `human_review` with the reason; the branch and the worktree are kept.
 * Never pushes.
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
    const note = autoMergedNote(
      previous.merge.baseBranch,
      previous.merge.mergeSha.slice(0, 12),
      previous.risk?.final,
    );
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

  // Steps 1 to 3 under the product merge lock (milestone 7 design 6.11): the gate again from
  // fresh facts, the decision, and the one merge path, so two merges cannot pass on top of each
  // other.
  type Step =
    | { kind: "moved" }
    | { kind: "human"; note: string; level: "info" | "warn" }
    | { kind: "merged"; baseBranch: string; mergeSha: string };
  const attempt = () =>
    mergeUnderLock(ctx, async (): Promise<Step> => {
      const headMatches = d.pathExists(ws.path)
        ? await worktreeAt(ctx, ws, verdict.headSha)
        : (await d.host.branchSha(project, ws.branch)) === verdict.headSha;
      const readiness = await readinessOf(ctx, project, verdict.headSha);
      const product = await readProductRisk(d.host, project, ws.baseSha);
      // A rerun after the merge finds the head already in the default branch.
      let upToDate = readiness.upToDate || readiness.alreadyMerged;
      if (!upToDate && headMatches && d.pathExists(ws.path)) {
        // Design 6.2 case a': a move only in brain/ counts as up to date.
        const brain = await brainOnlyMove(ctx, {
          project,
          ws,
          headSha: verdict.headSha,
          defaultSha: readiness.defaultSha,
        });
        upToDate = brain.brainOnly;
        if (!upToDate) {
          const turnProduct = await readTurnProductConfig(ctx, project);
          if (syncOffReason(ctx, turnProduct.config) === undefined) {
            // Design 6.1: the default branch moved between the gate and the merge.
            await moveTask(ctx, "automerge", "risk", "The default branch moved; syncing");
            return { kind: "moved" };
          }
        }
      }
      // Milestone 8 item 13: a medium change keeps the bounded check of this head from the gate,
      // with the branch condition from the fresh facts.
      const existing = await readGateCheck(ctx);
      const recorded = existing?.headSha === verdict.headSha ? existing.boundedMedium : undefined;
      const boundedMedium =
        risk.final !== "medium"
          ? undefined
          : !riskSettings(d.config).boundedMediumAutoMerge
            ? { eligible: false, detail: BOUNDED_MEDIUM_OFF }
            : recorded?.eligible && !upToDate
              ? {
                  eligible: false,
                  failed: "branch" as const,
                  detail: "the branch is not up to date",
                }
              : (recorded ?? { eligible: false, detail: "no bounded check for this head" });
      const fresh = decideGate({
        risk,
        headMatches,
        upToDate,
        autoMerge: autoMergeOn(ctx, product, state),
        ...(boundedMedium ? { boundedMedium } : {}),
        operatorAccepted: await hasOperatorAcceptedFindings(d.runLog, ctx.ref),
      });
      const sync = await gateSyncField(ctx, round, verdict.headSha);
      const check = buildCheck(ctx, {
        round,
        headSha: verdict.headSha,
        baseBranch: readiness.defaultBranch,
        risk,
        gate: fresh,
        ...(sync ? { sync } : {}),
        ...(boundedMedium ? { boundedMedium } : {}),
      });
      if (check.conclusion !== "success") {
        await recordGate(ctx, check);
        return { kind: "human", note: riskNote(risk, check, ws.branch), level: "info" };
      }
      if (existing?.conclusion !== "success" || existing.headSha !== verdict.headSha) {
        await recordGate(ctx, check);
      }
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
        mergedNote: (base, sha) => autoMergedNote(base, sha, risk.final),
      });
      if (result.status === "refused") {
        await recordMergeRefused(ctx, result.reason, result.detail);
        const note = `Automatic merge refused (${result.reason}): ${result.detail}. Nothing was lost: branch ${ws.branch} is intact`;
        await event(ctx, { type: "notice", step: "risk", note, data: { reason: result.reason } });
        return { kind: "human", note, level: "warn" };
      }
      return { kind: "merged", baseBranch: result.baseBranch, mergeSha: result.mergeSha };
    });

  let locked = await attempt();
  if (!locked.acquired && !d.queue) locked = await attempt();
  if (!locked.acquired) {
    if (d.queue) return deferForMergeLock(ctx);
    await event(ctx, {
      type: "notice",
      step: "risk",
      note: `Not merged yet: ${MERGE_BUSY_REASON}. Continue: apptoria resume ${ctx.task.id}`,
    });
    return "park";
  }
  const step = locked.value;
  if (step.kind === "moved") return "continue";
  if (step.kind === "human") return toHuman(step.note, step.level);
  await d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: autoMergedNote(step.baseBranch, step.mergeSha.slice(0, 12), risk.final),
  });
  return "continue";
}
