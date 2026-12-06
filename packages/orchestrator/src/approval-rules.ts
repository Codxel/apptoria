import type {
  ApprovalReason,
  Spec,
  SupervisorAnalyzeOutput,
  SupervisorPlanOutput,
  Task,
} from "@apptoria/core";

type Sensitive = "data_model" | "auth" | "payments";

/** Code patterns on `affectedFiles`. They can only add reasons, never remove one. */
export const SENSITIVE_PATH_PATTERNS: Record<Sensitive, RegExp[]> = {
  data_model: [/(^|\/)(migrations?|prisma|drizzle)\//i, /schema\.(prisma|sql)$/i, /\.sql$/i],
  auth: [/(auth|login|session|password|oauth|jwt)/i],
  payments: [/(payment|billing|invoice|stripe|checkout)/i],
};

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
  for (const point of analysis.points) {
    for (const area of point.areas) {
      if (area === "data_model" || area === "auth" || area === "payments") reasons.add(area);
    }
  }
  for (const file of spec.affectedFiles) {
    const normalized = file.replaceAll("\\", "/");
    for (const [area, patterns] of Object.entries(SENSITIVE_PATH_PATTERNS) as [
      Sensitive,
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
