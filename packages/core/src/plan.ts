import { z } from "zod";

export const ApprovalReasonSchema = z.enum([
  "new_project",
  "data_model",
  "auth",
  "payments",
  "contradicts_brain",
  "non_operator_requester",
  "unanswered_assumptions",
  "feedback_changes_scope",
]);
export type ApprovalReason = z.infer<typeof ApprovalReasonSchema>;

/** `00-analysis/approval.json` (latest) and one line per decision in `approvals.jsonl`. */
export const PlanApprovalSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    audience: z.literal("internal"),
    taskId: z.string(),
    planVersion: z.number().int().min(1),
    /** sha256 of plan.internal.md, so the approval names the exact plan. */
    planSha256: z.string().regex(/^[a-f0-9]{64}$/),
    required: z.boolean(),
    reasons: z.array(ApprovalReasonSchema),
    decision: z.enum(["approved", "auto", "refine", "cancelled"]),
    comments: z.string().optional(),
    decidedBy: z.string().min(1),
    role: z.enum(["operator", "user", "system"]),
    decidedAt: z.iso.datetime(),
  })
  .refine((a) => a.required || (a.decision === "auto" && a.role === "system"), {
    message: "a plan that needs no approval is approved automatically by the system",
  })
  .refine((a) => a.decision !== "auto" || !a.required, {
    message: "a plan that needs approval cannot be approved automatically",
  })
  .refine((a) => a.decision !== "refine" || (a.comments ?? "").trim().length > 0, {
    message: "keep refining needs comments",
  });
export type PlanApproval = z.infer<typeof PlanApprovalSchema>;

/**
 * Pure (milestone 6 design 9.3). The approval reasons of a plan updated by preview feedback: every
 * reason of `base` that the last approval did not already cover, plus `feedback_changes_scope`
 * when the scope changed.
 */
export function feedbackPlanReasons(input: {
  /** `planApprovalReasons` of the new plan. */
  base: readonly ApprovalReason[];
  /** Reasons of the latest approval record whose decision is approved or auto. */
  approvedBefore: readonly ApprovalReason[];
  scopeChanged: boolean;
}): ApprovalReason[] {
  const before = new Set(input.approvedBefore);
  const out = input.base.filter((r) => !before.has(r) && r !== "feedback_changes_scope");
  if (input.scopeChanged) out.push("feedback_changes_scope");
  return out;
}
