import { z } from "zod";

export const ApprovalReasonSchema = z.enum([
  "new_project",
  "data_model",
  "auth",
  "payments",
  "contradicts_brain",
  "non_operator_requester",
  "unanswered_assumptions",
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
