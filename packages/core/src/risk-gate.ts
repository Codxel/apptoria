import { z } from "zod";
import type { MergeDecision } from "./decision.js";
import { type Risk, type RiskLevel, RiskLevelSchema } from "./risk.js";

/** Why the gate does not let the factory merge on its own. `decideGate` sets the report order. */
export const GATE_BLOCKERS = [
  "risk_medium",
  "risk_high",
  "classifier_unavailable",
  "base_moved",
  "head_changed",
  "auto_merge_off",
  "feedback_pending",
] as const;
export const GateBlockerSchema = z.enum(GATE_BLOCKERS);
export type GateBlocker = z.infer<typeof GateBlockerSchema>;

export const GateConclusionSchema = z.enum(["success", "action_required"]);
export type GateConclusion = z.infer<typeof GateConclusionSchema>;

/**
 * `06-risk/risk-gate.json`: the `risk-gate` check, shaped like a check run so phase 2 can post the
 * same record to a pull request (milestone 4 design 3.3). `title` and `summary` come from
 * `gateTexts` and are client-safe.
 */
export const RiskGateCheckSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    name: z.literal("risk-gate"),
    taskId: z.string(),
    tenantId: z.string(),
    projectId: z.string(),
    round: z.number().int().min(1),
    headSha: z.string(),
    baseBranch: z.string(),
    status: z.literal("completed"),
    conclusion: GateConclusionSchema,
    risk: RiskLevelSchema,
    blockers: z.array(GateBlockerSchema),
    /** Code-generated, client-safe. */
    title: z.string(),
    /** Code-generated, client-safe. */
    summary: z.string(),
    completedAt: z.iso.datetime(),
    /** The sync that made this head (milestone 7 design 3.5), when it is a synced head. */
    sync: z
      .strictObject({
        n: z.number().int().min(1),
        round: z.number().int().min(2),
        kind: z.enum(["clean", "shared", "integrate"]),
        defaultSha: z.string(),
        reviewedHeadSha: z.string(),
      })
      .optional(),
  })
  .refine((c) => (c.conclusion === "success") === (c.blockers.length === 0), {
    message: "the conclusion is success exactly when there is no blocker",
    path: ["conclusion"],
  });
export type RiskGateCheck = z.infer<typeof RiskGateCheckSchema>;

export type GateDecision = { conclusion: GateConclusion; blockers: GateBlocker[] };

/**
 * Pure. `success` only for low risk, an up-to-date branch, and automatic merge on. Blockers in
 * this order: `head_changed`, the risk blocker, `base_moved`, `auto_merge_off`,
 * `feedback_pending` (preview feedback that was not used, milestone 6 design 9.5).
 */
export function decideGate(input: {
  risk: Risk;
  headMatches: boolean;
  upToDate: boolean;
  autoMerge: boolean;
  feedbackPending?: boolean;
}): GateDecision {
  const { risk } = input;
  const blockers: GateBlocker[] = [];
  if (!input.headMatches) blockers.push("head_changed");
  if (risk.final !== "low") {
    const modelUnavailable =
      risk.model.status === "failed" || risk.model.status === "skipped_budget";
    if (risk.final === "high" && risk.rules.level !== "high" && modelUnavailable) {
      // High only because the model could not answer.
      blockers.push("classifier_unavailable");
    } else {
      blockers.push(risk.final === "high" ? "risk_high" : "risk_medium");
    }
  }
  if (!input.upToDate) blockers.push("base_moved");
  if (!input.autoMerge) blockers.push("auto_merge_off");
  if (input.feedbackPending) blockers.push("feedback_pending");
  return { conclusion: blockers.length === 0 ? "success" : "action_required", blockers };
}

export type GateAllowance = { allowed: true } | { allowed: false; reason: string };

/** Pure. The single rule every merge path and the hook use. */
export function gateAllowsMerge(input: {
  headSha: string;
  actor: "factory" | "operator";
  check?: RiskGateCheck;
  decision?: MergeDecision;
}): GateAllowance {
  if (input.actor === "factory") {
    const { check } = input;
    if (!check)
      return { allowed: false, reason: "no risk-gate check was recorded for this change" };
    if (check.headSha !== input.headSha) {
      return { allowed: false, reason: "the risk-gate check is for another head" };
    }
    if (check.conclusion !== "success") {
      return {
        allowed: false,
        reason: `the risk-gate check needs approval (${check.blockers.join(", ")})`,
      };
    }
    return { allowed: true };
  }
  const { decision } = input;
  if (!decision)
    return { allowed: false, reason: "no Operator decision was recorded for this change" };
  if (decision.role !== "operator" || decision.decision !== "approved") {
    return { allowed: false, reason: "the latest decision is not an Operator approval" };
  }
  if (decision.headSha !== input.headSha) {
    return { allowed: false, reason: "the Operator approved another head" };
  }
  return { allowed: true };
}

/**
 * Pure. What the merge hook asks: is this head cleared at all, by a successful check or by an
 * Operator approval of the same head.
 */
export function gateClearsHead(input: {
  headSha: string;
  check?: RiskGateCheck;
  decision?: MergeDecision;
}): GateAllowance {
  const factory = gateAllowsMerge({ ...input, actor: "factory" });
  if (factory.allowed) return factory;
  const operator = gateAllowsMerge({ ...input, actor: "operator" });
  if (operator.allowed) return operator;
  return { allowed: false, reason: `${factory.reason}; ${operator.reason}` };
}

/** One client-safe phrase per blocker. No rule ids, model reasons, paths, or machine names. */
export const GATE_BLOCKER_TEXT: Readonly<Record<GateBlocker, string>> = {
  head_changed: "the change was edited after it was checked",
  risk_high: "the change is high risk",
  risk_medium: "the change is medium risk",
  classifier_unavailable: "the automatic risk check could not run",
  base_moved: "the default branch moved since this change started",
  auto_merge_off: "automatic merge is off",
  feedback_pending: "feedback on a preview has not been used",
};

const RISK_BLOCKERS: readonly GateBlocker[] = ["risk_high", "risk_medium"];

/**
 * The check's `title` and `summary`, from a fixed table keyed by conclusion and blockers
 * (milestone 4 design 3.3). Client-safe by construction.
 */
export function gateTexts(input: {
  risk: RiskLevel;
  conclusion: GateConclusion;
  blockers: readonly GateBlocker[];
}): { title: string; summary: string } {
  const head = `Risk: ${input.risk}.`;
  if (input.conclusion === "success" || input.blockers.length === 0) {
    return {
      title: `${head} Merges automatically.`,
      summary:
        "The change is low risk, the branch is up to date with the default branch, and automatic merge is on.",
    };
  }
  const first = input.blockers[0];
  const title =
    first === undefined || RISK_BLOCKERS.includes(first)
      ? `${head} Waiting for approval.`
      : `${head} Waiting for approval: ${GATE_BLOCKER_TEXT[first]}.`;
  const reasons = input.blockers.map((b) => GATE_BLOCKER_TEXT[b]);
  return { title, summary: `Waiting for approval because ${reasons.join("; ")}.` };
}
