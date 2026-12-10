import {
  type ApprovalReason,
  feedbackPlanReasons,
  SENSITIVE_PATH_PATTERNS,
  type SensitiveArea,
  type Spec,
  type SupervisorAnalyzeOutput,
  type SupervisorPlanOutput,
  type Task,
  touchedSensitiveAreas,
} from "@apptoria/core";

/** Moved to core (milestone 4 design 5.1); re-exported for existing importers. */
/** Pure, in core (milestone 6 design 9.3); re-exported beside `planApprovalReasons`. */
export { feedbackPlanReasons, SENSITIVE_PATH_PATTERNS };

const ORDER: ApprovalReason[] = [
  "new_project",
  "data_model",
  "auth",
  "payments",
  "contradicts_brain",
  "non_operator_requester",
  "unanswered_assumptions",
];

/**
 * Why a plan needs human approval (docs/task-lifecycle.md, design 5.2 plan_ready). Pure code: the
 * model's declarations count, and code patterns can add reasons the model did not declare. An
 * empty list means the plan is approved automatically.
 */
export function planApprovalReasons(
  task: Pick<Task, "kind" | "requestedBy">,
  analysis: Pick<SupervisorAnalyzeOutput, "points">,
  spec: Pick<Spec | SupervisorPlanOutput, "sensitiveAreas" | "affectedFiles" | "contradictsBrain">,
  operator: string,
): ApprovalReason[] {
  const reasons = new Set<ApprovalReason>();
  if (task.kind === "new_project") reasons.add("new_project");

  for (const area of spec.sensitiveAreas) reasons.add(area);
  // Milestone 8 item 8: a point that excludes an area ("no users and no payments") adds nothing.
  for (const area of touchedSensitiveAreas(analysis.points)) reasons.add(area);
  for (const file of spec.affectedFiles) {
    const normalized = file.replaceAll("\\", "/");
    for (const [area, patterns] of Object.entries(SENSITIVE_PATH_PATTERNS) as [
      SensitiveArea,
      RegExp[],
    ][]) {
      if (patterns.some((p) => p.test(normalized))) reasons.add(area);
    }
  }

  if (spec.contradictsBrain.length > 0 || analysis.points.some((p) => p.contradictsBrain)) {
    reasons.add("contradicts_brain");
  }
  if (task.requestedBy !== operator) reasons.add("non_operator_requester");
  if (
    analysis.points.some(
      (p) => p.source.kind === "assumption" && (p.impact === "medium" || p.impact === "high"),
    )
  ) {
    reasons.add("unanswered_assumptions");
  }
  return ORDER.filter((r) => reasons.has(r));
}
