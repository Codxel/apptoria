import { z } from "zod";

export const ReviewerKindSchema = z.enum(["security", "ux", "ui", "code"]);
export type ReviewerKind = z.infer<typeof ReviewerKindSchema>;

export const SeveritySchema = z.enum(["critical", "high", "medium", "low", "info"]);
export type Severity = z.infer<typeof SeveritySchema>;

export const FindingSchema = z.object({
  id: z.string().min(1),
  severity: SeveritySchema,
  title: z.string().min(1),
  detail: z.string(),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  suggestedFix: z.string().optional(),
});
export type Finding = z.infer<typeof FindingSchema>;

/** `review.json`, written by each reviewer with a clean context. */
export const ReviewSchema = z.object({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  reviewer: ReviewerKindSchema,
  summary: z.string(),
  findings: z.array(FindingSchema),
});
export type Review = z.infer<typeof ReviewSchema>;

/** A review passes when it has no open critical or high findings. */
export function reviewPasses(review: Review): boolean {
  return !review.findings.some((f) => f.severity === "critical" || f.severity === "high");
}
