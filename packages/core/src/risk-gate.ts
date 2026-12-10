import { z } from "zod";
import type { MergeDecision } from "./decision.js";
import { effectiveModelLevel, type Risk, type RiskLevel, RiskLevelSchema } from "./risk.js";
import { changedLinesOutsideTests, type RiskRulesInput } from "./risk-rules.js";
import type { TaskKind } from "./task.js";

/**
 * The conditions of a bounded medium change (milestone 8 item 13, decision 0027), in the order
 * they are checked. The first that fails is recorded.
 */
export const BOUNDED_MEDIUM_CONDITIONS = [
  "levels",
  "review",
  "operator_accepted",
  "verification",
  "rules",
  "new_route",
  "size",
  "branch",
  "new_project",
] as const;
export const BoundedMediumConditionSchema = z.enum(BOUNDED_MEDIUM_CONDITIONS);
export type BoundedMediumCondition = z.infer<typeof BoundedMediumConditionSchema>;

/** Changed lines outside tests a bounded medium change stays under (fixed, not the threshold). */
export const BOUNDED_MEDIUM_MAX_LINES = 400;

/** Rule hits that keep a medium change from merging on its own (condition 5). */
export const BOUNDED_MEDIUM_EXCLUDED_RULES: readonly string[] =
  "F1 F2 H1 H2 H3 H4 H5 H6 H7 H8 S1 M3 M5".split(" ");

/**
 * Files that define a page or an API route in the web stack (condition 6): the Next.js app router
 * (a `page` or `route` file under an `app` folder, also under `src/`) and any file under a
 * `pages` folder (the pages router). The UI detection of the review step has no route patterns,
 * so these are the only ones.
 */
const ROUTE_FILE_PATTERNS: readonly RegExp[] = [
  /(^|\/)app\/(.+\/)?(page|route)\.(tsx?|jsx?|mjs|mdx)$/i,
  /(^|\/)pages\/.+\.(tsx?|jsx?|mjs|mdx)$/i,
];

/** True for a file that defines a page or an API route in the web stack. */
export function isRouteFile(path: string): boolean {
  const p = path.replaceAll("\\", "/");
  return ROUTE_FILE_PATTERNS.some((r) => r.test(p));
}

const dirOf = (path: string) => {
  const i = path.lastIndexOf("/");
  return i < 0 ? "" : path.slice(0, i);
};

/**
 * Route files the change adds in a folder that did not exist before it (condition 6). A folder
 * existed before when a file of the head that the change did not add, or a file the change
 * deleted, is inside it.
 */
export function newRouteFiles(
  files: RiskRulesInput["files"],
  headFiles: readonly string[],
): string[] {
  const norm = (p: string) => p.replaceAll("\\", "/");
  const added = new Set(files.filter((f) => f.status === "added").map((f) => norm(f.path)));
  const before = [
    ...headFiles.map(norm).filter((p) => !added.has(p)),
    ...files.filter((f) => f.status === "deleted").map((f) => norm(f.path)),
  ];
  const existed = (dir: string) => before.some((p) => p.startsWith(`${dir}/`));
  return [...added].filter((p) => isRouteFile(p) && !existed(dirOf(p)));
}

/** What the bounded medium check reads (milestone 8 item 13). */
export type BoundedMediumInput = {
  risk: Pick<Risk, "rules" | "model">;
  /** The review the approval comes from: a carried approval names the round it was carried from. */
  review: {
    round: number;
    decision: "approve" | "changes_requested";
    decidedBy: "approver" | "rule" | "operator" | "factory";
    waived: number;
    /** Findings of severity high or critical in every review of that round. */
    severeFindings: number;
  };
  /** Findings the Operator accepted in the task (item 14). */
  operatorAccepted: number;
  /** The CI report of the head being merged; undefined when there is none. */
  verification?: { passed: boolean; testsRun: boolean };
  files: RiskRulesInput["files"];
  /** Tracked files of the head, to tell a new route folder from an existing one. */
  headFiles: readonly string[];
  upToDate: boolean;
  /** The task asked for manual merge (`--no-auto-merge`). */
  manualMerge: boolean;
  taskKind: TaskKind;
};

/** Stored in the gate check: whether a medium change may merge on its own, and why not. */
export const BoundedMediumSchema = z.strictObject({
  eligible: z.boolean(),
  failed: BoundedMediumConditionSchema.optional(),
  /** Client-safe, from code: the failed condition in words, such as "2 review rounds". */
  detail: z.string().optional(),
});
export type BoundedMedium = z.infer<typeof BoundedMediumSchema>;

/**
 * Pure (milestone 8 item 13). Checks the nine conditions in order and returns the first that
 * fails, in words. Eligible only when all hold.
 */
export function checkBoundedMedium(input: BoundedMediumInput): BoundedMedium {
  const fail = (failed: BoundedMediumCondition, detail: string): BoundedMedium => ({
    eligible: false,
    failed,
    detail,
  });
  const { risk, review } = input;
  const model = effectiveModelLevel(risk.model, risk.rules.level);
  if (risk.rules.level === "high" || model === "high") {
    return fail("levels", "the rules or the classifier rate it high");
  }
  if (review.round !== 1) return fail("review", `${review.round} review rounds`);
  if (
    review.decision !== "approve" ||
    (review.decidedBy !== "approver" && review.decidedBy !== "rule")
  ) {
    return fail("review", "the review did not approve it");
  }
  if (review.severeFindings > 0) return fail("review", "a review found a high or critical issue");
  if (review.waived > 0) return fail("review", "the approval waived a finding");
  if (input.operatorAccepted > 0) {
    return fail(
      "operator_accepted",
      `you accepted ${input.operatorAccepted === 1 ? "a finding" : `${input.operatorAccepted} findings`}`,
    );
  }
  if (!input.verification?.passed || !input.verification.testsRun) {
    return fail("verification", "verification did not pass with tests on this head");
  }
  const hits = new Set(risk.rules.hits.map((h) => h.rule));
  if (hits.has("M3")) return fail("rules", "it touches dependencies");
  if (hits.has("M5")) {
    return fail("rules", "it changes files outside copy, styles, UI, assets, and tests");
  }
  if (BOUNDED_MEDIUM_EXCLUDED_RULES.some((r) => hits.has(r))) {
    return fail("rules", "it touches a sensitive or critical path");
  }
  if (newRouteFiles(input.files, input.headFiles).length > 0) {
    return fail("new_route", "it adds a new page or API route");
  }
  const lines = changedLinesOutsideTests(input.files);
  if (lines >= BOUNDED_MEDIUM_MAX_LINES) {
    return fail("size", `${lines} changed lines outside tests`);
  }
  if (!input.upToDate) return fail("branch", "the branch is not up to date");
  if (input.manualMerge) return fail("branch", "the task asked for manual merge");
  if (input.taskKind === "new_project") return fail("new_project", "it is a new project");
  return { eligible: true };
}

/** Why the gate does not let the factory merge on its own. `decideGate` sets the report order. */
export const GATE_BLOCKERS = [
  "risk_medium",
  "risk_high",
  "classifier_unavailable",
  "base_moved",
  "head_changed",
  "auto_merge_off",
  "feedback_pending",
  "operator_accepted",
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
    /** Milestone 8 item 13: the bounded medium check of a medium change. */
    boundedMedium: BoundedMediumSchema.optional(),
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
 * Pure. `success` only for low risk (or a medium risk whose bounded check is eligible, milestone 8
 * item 13), an up-to-date branch, and automatic merge on. Blockers in this order: `head_changed`,
 * the risk blocker, `base_moved`, `auto_merge_off`, `feedback_pending` (preview feedback that
 * was not used, milestone 6 design 9.5), `operator_accepted` (milestone 8 item 14).
 */
export function decideGate(input: {
  risk: Risk;
  headMatches: boolean;
  upToDate: boolean;
  autoMerge: boolean;
  feedbackPending?: boolean;
  /** The bounded medium check; only an eligible one lets a medium change pass. */
  boundedMedium?: BoundedMedium;
  /**
   * The Operator accepted a review finding of this task (milestone 8 item 14, decision 0027): the
   * Operator approves the merge, whatever the risk.
   */
  operatorAccepted?: boolean;
}): GateDecision {
  const { risk } = input;
  const blockers: GateBlocker[] = [];
  if (!input.headMatches) blockers.push("head_changed");
  const bounded = risk.final === "medium" && input.boundedMedium?.eligible === true;
  if (risk.final !== "low" && !bounded) {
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
  if (input.operatorAccepted) blockers.push("operator_accepted");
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
  operator_accepted: "a review finding was accepted without a change",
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
  /** Why a medium change does not merge on its own (milestone 8 item 13), client-safe. */
  boundedDetail?: string;
}): { title: string; summary: string } {
  const head = `Risk: ${input.risk}.`;
  if ((input.conclusion === "success" || input.blockers.length === 0) && input.risk === "medium") {
    return {
      title: `${head} Merges automatically.`,
      summary:
        "The change is medium risk within the bounds for automatic merge: approved in the first review round, tested, small, with no dependency, sensitive area, or new route; the branch is up to date and automatic merge is on.",
    };
  }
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
  const reasons = input.blockers.map((b) =>
    b === "risk_medium" && input.boundedDetail !== undefined
      ? `${GATE_BLOCKER_TEXT[b]} (${input.boundedDetail})`
      : GATE_BLOCKER_TEXT[b],
  );
  return { title, summary: `Waiting for approval because ${reasons.join("; ")}.` };
}
