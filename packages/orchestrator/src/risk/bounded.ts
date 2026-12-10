import {
  type BoundedMedium,
  checkBoundedMedium,
  type Risk,
  type RiskRulesInput,
  type RunState,
  readOperatorAccepted,
  type Verdict,
  type Workspace,
} from "@apptoria/core";
import type { Ctx } from "../context.js";
import { finalCiReports, readReviews, readVerdict } from "../handlers/reviewing.js";
import { syncRoundOf } from "../sync/carry.js";
import { riskSettings } from "./assess.js";

/** Recorded when `risk.boundedMediumAutoMerge` is false. */
export const BOUNDED_MEDIUM_OFF = "automatic merge of medium changes is off";

/**
 * The verdict the approval comes from: an approval a sync carried by rule (milestone 7 design
 * 6.5) is followed back to the round that was reviewed, because a carried round had no review.
 */
async function reviewedVerdict(ctx: Ctx, verdict: Verdict): Promise<Verdict> {
  let current = verdict;
  for (let guard = 0; guard < 50 && current.decidedBy === "rule"; guard++) {
    const record = await syncRoundOf(ctx, current.round - 1);
    if (!record || record.builder || record.reviewedRound >= current.round) break;
    const earlier = await readVerdict(ctx, record.reviewedRound);
    if (!earlier) break;
    current = earlier;
  }
  return current;
}

/**
 * Milestone 8 item 13: the bounded medium check of the head being merged, from the run log and
 * the worktree. Undefined for a change that is not medium; not eligible, with the reason, when
 * the setting is off.
 */
export async function boundedMediumFor(
  ctx: Ctx,
  input: {
    risk: Risk;
    verdict: Verdict;
    ws: Workspace;
    state: Pick<RunState, "autoMerge">;
    upToDate: boolean;
    /** The diff the rules saw, when the caller has it. */
    files?: RiskRulesInput["files"];
  },
): Promise<BoundedMedium | undefined> {
  const { risk, verdict, ws } = input;
  if (risk.final !== "medium") return undefined;
  if (!riskSettings(ctx.d.config).boundedMediumAutoMerge) {
    return { eligible: false, detail: BOUNDED_MEDIUM_OFF };
  }
  const reviewed = await reviewedVerdict(ctx, verdict);
  const reviews = Object.values(await readReviews(ctx, reviewed.round));
  const severeFindings = reviews
    .flatMap((r) => r.findings)
    .filter((f) => f.severity === "high" || f.severity === "critical").length;
  const accepted = await readOperatorAccepted(ctx.d.runLog, ctx.ref);
  const report = (await finalCiReports(ctx)).filter((r) => r.headSha === verdict.headSha).at(-1);
  const files =
    input.files ??
    (await ctx.d.host.diff(ws, ws.baseSha)).files.map((f) => ({
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
    }));
  return checkBoundedMedium({
    risk,
    review: {
      round: reviewed.round,
      decision: reviewed.decision,
      decidedBy: reviewed.decidedBy,
      waived: reviewed.waived.length,
      severeFindings,
    },
    operatorAccepted: accepted.length,
    ...(report
      ? {
          verification: {
            passed: report.passed && report.noChange !== true,
            testsRun: report.checks.some((c) => c.name === "test" && c.status === "passed"),
          },
        }
      : {}),
    files,
    headFiles: await ctx.d.host.listFiles(ws),
    upToDate: input.upToDate,
    manualMerge: input.state.autoMerge === false,
    taskKind: ctx.task.kind,
  });
}
