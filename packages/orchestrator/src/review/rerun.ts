import {
  codeScopeChanged,
  FINDING_PREFIX,
  type Review,
  type ReviewerKind,
  ReviewerKindSchema,
  securityScopeChanged,
  type Verdict,
} from "@apptoria/core";
import { isUiPath } from "./ui-detect.js";

export const NO_UI_REASON = "no UI in this change";

/** What happens to one reviewer in a round (design 8.4 step 5). */
export type ReviewerPlan =
  | { kind: ReviewerKind; action: "run" }
  /** A valid review with the same round and head is already on disk. */
  | { kind: ReviewerKind; action: "reuse"; review: Review }
  /** Written by rule, no model call: no UI in this change. */
  | { kind: ReviewerKind; action: "skip"; review: Review }
  /** The previous round's review, copied with the new round and head. No model call. */
  | { kind: ReviewerKind; action: "carry"; review: Review };

/** The review code writes for `ux` or `ui` when the change has no UI. */
export function skippedReview(input: {
  taskId: string;
  kind: ReviewerKind;
  round: number;
  headSha: string;
}): Review {
  return {
    schemaVersion: 1,
    taskId: input.taskId,
    reviewer: input.kind,
    round: input.round,
    headSha: input.headSha,
    status: "skipped",
    statusReason: NO_UI_REASON,
    evidence: "diff",
    decidedBy: "rule",
    summary: `Not reviewed: ${NO_UI_REASON}.`,
    findings: [],
  };
}

/** A previous review carried into this round; `carriedFromRound` names the round that ran it. */
export function carriedReview(previous: Review, round: number, headSha: string): Review {
  return {
    ...previous,
    round,
    headSha,
    status: "carried_forward",
    carriedFromRound:
      previous.status === "carried_forward"
        ? (previous.carriedFromRound ?? previous.round)
        : previous.round,
  };
}

function namedInVerdict(kind: ReviewerKind, verdict: Verdict | undefined): boolean {
  const prefix = `${FINDING_PREFIX[kind]}-`;
  return (verdict?.changes ?? []).some((c) => c.findingId?.startsWith(prefix) === true);
}

/**
 * Decides, per reviewer, whether to run it, reuse a review on disk, skip it by rule, or carry
 * the previous review forward:
 * - a valid review with the same round and head is never rerun (milestone 8 item 16);
 * - round 1 always runs security and code;
 * - from round 2 (milestone 8 item 17), code reruns when a file that is not a test or a doc
 *   changed since its last review, security when a sensitive, manifest, lock, server, API route,
 *   config, or env file changed, and either one when the previous verdict named one of its
 *   findings; otherwise the previous review is carried forward;
 * - ux and ui are skipped by rule when the change has no UI; from round 2 they rerun only when
 *   the previous verdict named one of their findings or a UI file changed since the last review;
 * - in a round with changes at least one reviewer runs: when the rules carry all four, code runs.
 */
export function planReviewers(input: {
  taskId: string;
  round: number;
  headSha: string;
  hasUi: boolean;
  /** Valid reviews of this round already on disk. */
  existing: Partial<Record<ReviewerKind, Review>>;
  /** Reviews of the previous round. */
  previous: Partial<Record<ReviewerKind, Review>>;
  previousVerdict?: Verdict;
  changedSinceLastReview: readonly string[];
}): ReviewerPlan[] {
  const changed = input.changedSinceLastReview;
  const uiChanged = changed.some(isUiPath);
  const carryable = (kind: ReviewerKind): Review | undefined => {
    const previous = input.previous[kind];
    if (input.round < 2 || previous === undefined || previous.status === "skipped") {
      return undefined;
    }
    return namedInVerdict(kind, input.previousVerdict) ? undefined : previous;
  };
  const carry = (kind: ReviewerKind, previous: Review): ReviewerPlan => ({
    kind,
    action: "carry",
    review: carriedReview(previous, input.round, input.headSha),
  });
  const plans = ReviewerKindSchema.options.map((kind): ReviewerPlan => {
    const onDisk = input.existing[kind];
    if (onDisk && onDisk.round === input.round && onDisk.headSha === input.headSha) {
      return { kind, action: "reuse", review: onDisk };
    }
    if (kind === "security" || kind === "code") {
      const previous = carryable(kind);
      const inScope =
        kind === "security" ? securityScopeChanged(changed) : codeScopeChanged(changed);
      return previous !== undefined && !inScope ? carry(kind, previous) : { kind, action: "run" };
    }
    if (!input.hasUi) {
      return {
        kind,
        action: "skip",
        review: skippedReview({
          taskId: input.taskId,
          kind,
          round: input.round,
          headSha: input.headSha,
        }),
      };
    }
    const previous = carryable(kind);
    return previous !== undefined && !uiChanged ? carry(kind, previous) : { kind, action: "run" };
  });
  const anyRuns = plans.some((p) => p.action === "run" || p.action === "reuse");
  if (changed.length > 0 && !anyRuns) {
    return plans.map((p) => (p.kind === "code" ? { kind: "code", action: "run" } : p));
  }
  return plans;
}
