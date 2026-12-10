import type {
  AgentToolServer,
  ApproverOutput,
  BrainSnapshot,
  Review,
  ReviewBundle,
  ScopeRuling,
  Spec,
  Task,
  ToolGuard,
  Verdict,
} from "@apptoria/core";
import { renderBrainContext } from "../brain-context.js";
import {
  fill,
  jsonBlock,
  OPERATOR_DECISIONS_RULE,
  type OperatorDecisionView,
  operatorDecisionsBlock,
  RULES_BLOCK,
} from "../prompt-common.js";
import { promptVersion } from "../prompt-version.js";
import type { MachineCall } from "../run-machine.js";
import { WIRE_SCHEMAS } from "../wire-schemas.js";
import { ApproverOutputSchema } from "./schema.js";
import { validateVerdict } from "./validate.js";

const ROLE =
  "You consolidate four independent reviews into one verdict. You decide from the findings you are given, not from your own opinion of the code. You cannot see the code.";

const CORE_FILES = ["security.md", "conventions.md"] as const;

const INSTRUCTIONS = [
  "Any in-scope critical or high finding means changes_requested. You cannot waive them.",
  "Each medium finding goes in changes or in waived with a concrete reason. Leave low and info findings out.",
  "Order changes by priority: security, then correctness, then the rest; within a group by severity. Write one imperative instruction per finding, naming file and line.",
  "Merge duplicates into the higher-severity finding and waive the other with the reason `duplicate of <id>`.",
  "If a finding repeats from the previous round, say so and be more specific about what was still wrong.",
  "Never add a change that no finding supports.",
  "A finding accepted by the Operator is closed for this task: never put it in changes or waived. When a finding of this round repeats one the Operator accepted, it is listed as accepted too.",
];

/** Static text of the approver user prompt; placeholders in braces. */
const USER = {
  intro:
    "Decide the verdict for task {taskId}. This is review round {round} ({cycleRound} of {max} in this review cycle).",
  reviews: "The four reviews of this round, with their in-scope findings:",
  outOfScope:
    "Findings moved to the backlog as out of scope. You cannot reference them in changes or waived:",
  noOutOfScope: "No finding was moved out of scope.",
  accepted:
    "Findings accepted by the Operator. They are closed: do not request a change for them and do not list them in changes or waived:",
  previous: "Your verdicts of earlier rounds:",
  noPrevious: "There are no earlier verdicts.",
};

export const PROMPT_VERSION = promptVersion(
  [
    ROLE,
    JSON.stringify(CORE_FILES),
    RULES_BLOCK,
    JSON.stringify(INSTRUCTIONS),
    JSON.stringify(USER),
    OPERATOR_DECISIONS_RULE,
  ].join("\n"),
);

/** A finding the Operator accepted, as the approver sees it (milestone 8 design item 4). */
export type AcceptedFindingView = {
  id: string;
  reviewer: string;
  severity: string;
  title: string;
  file?: string;
  reason: string;
};

/**
 * The output without entries that cite an accepted finding (code enforces design item 4). A
 * change request left with no change becomes an approval.
 */
export function withoutAccepted(
  output: ApproverOutput,
  accepted: ReadonlySet<string>,
): ApproverOutput {
  const changes = output.changes.filter((c) => !accepted.has(c.findingId));
  const removed = changes.length < output.changes.length;
  return {
    ...output,
    decision: removed && changes.length === 0 ? "approve" : output.decision,
    changes,
    waived: output.waived.filter((w) => !accepted.has(w.findingId)),
  };
}

/** The approver (design 7.3): no built-in tools, brain tools only. */
export function approverCall(input: {
  task: Task;
  spec: Spec;
  round: number;
  maxRounds: number;
  /** The round the current approval cycle started after (an Operator change request). */
  cycleBase?: number;
  reviews: Review[];
  ruling?: ScopeRuling;
  bundle: Pick<ReviewBundle, "ci">;
  previousVerdicts: Verdict[];
  /**
   * Findings of this round the Operator accepted (milestone 8 design item 4). `reviews` should not
   * hold them; they are shown apart and never required in changes or waived.
   */
  accepted?: AcceptedFindingView[];
  /** Every Operator instruction of the task, oldest first (milestone 8 design item 3). */
  operatorDecisions?: OperatorDecisionView[];
  brain: BrainSnapshot;
  cwd: string;
  guard: ToolGuard;
  toolServers: AgentToolServer[];
}): MachineCall<ApproverOutput> {
  const system = [
    ROLE,
    renderBrainContext(input.brain, { coreFiles: CORE_FILES, tools: true }),
    RULES_BLOCK,
    ["<instructions>", ...INSTRUCTIONS.map((line) => `- ${line}`), "</instructions>"].join("\n"),
  ].join("\n\n");

  const outOfScopeIds = new Set(
    (input.ruling?.rulings ?? [])
      .filter((r) => r.ruling === "out_of_scope")
      .map((r) => r.findingId),
  );
  const reviews = input.reviews.map((r) => ({
    reviewer: r.reviewer,
    status: r.status,
    evidence: r.evidence,
    summary: r.summary,
    findings: r.findings.filter((f) => !outOfScopeIds.has(f.id)),
  }));
  const outOfScope = input.reviews.flatMap((r) =>
    r.findings
      .filter((f) => outOfScopeIds.has(f.id))
      .map((f) => ({ id: f.id, severity: f.severity, title: f.title })),
  );
  const tests = input.bundle.ci.map((c) => ({
    unitId: c.unitId,
    attempt: c.attempt,
    passed: c.passed,
    checks: c.checks,
  }));
  const previous = input.previousVerdicts.map((v) => ({
    round: v.round,
    decision: v.decision,
    changes: v.changes,
    waived: v.waived,
    reasoning: v.reasoning,
  }));
  const max = Math.max(1, input.maxRounds);
  const prompt = [
    fill(USER.intro, {
      taskId: input.task.id,
      round: String(input.round),
      cycleRound: String(((input.round - (input.cycleBase ?? 0) - 1) % max) + 1),
      max: String(max),
    }),
    jsonBlock("spec", {
      goal: input.spec.goal,
      acceptanceCriteria: input.spec.acceptanceCriteria,
    }),
    jsonBlock("test_results", tests),
    `${USER.reviews}\n${jsonBlock("reviews", reviews)}`,
    outOfScope.length > 0
      ? `${USER.outOfScope}\n${jsonBlock("out_of_scope", outOfScope)}`
      : USER.noOutOfScope,
    ...(input.accepted && input.accepted.length > 0
      ? [`${USER.accepted}\n${jsonBlock("accepted_by_operator", input.accepted)}`]
      : []),
    ...(operatorDecisionsBlock(input.operatorDecisions)
      ? [operatorDecisionsBlock(input.operatorDecisions)]
      : []),
    previous.length > 0
      ? `${USER.previous}\n${jsonBlock("previous_verdicts", previous)}`
      : USER.noPrevious,
  ].join("\n\n");

  const reviewsForCheck = input.reviews;
  const ruling = input.ruling;
  const acceptedIds = new Set((input.accepted ?? []).map((a) => a.id));
  return {
    machine: "approver",
    step: "approve",
    round: input.round,
    systemPrompt: { kind: "custom", text: system },
    prompt,
    promptVersion: PROMPT_VERSION,
    cwd: input.cwd,
    tools: [],
    toolServers: input.toolServers,
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.approver,
    schema: ApproverOutputSchema,
    validate: (output) =>
      validateVerdict(withoutAccepted(output, acceptedIds), {
        reviews: reviewsForCheck,
        ...(ruling !== undefined ? { ruling } : {}),
      }),
  };
}
