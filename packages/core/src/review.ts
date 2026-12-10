import { z } from "zod";
import type { ScopeRuling } from "./scope.js";

export const ReviewerKindSchema = z.enum(["security", "ux", "ui", "code"]);
export type ReviewerKind = z.infer<typeof ReviewerKindSchema>;

export const SeveritySchema = z.enum(["critical", "high", "medium", "low", "info"]);
export type Severity = z.infer<typeof SeveritySchema>;

/** Id prefix of each reviewer's findings, for example `SEC-1`. */
export const FINDING_PREFIX = { security: "SEC", ux: "UX", ui: "UI", code: "CODE" } as const;

const findingShape = {
  id: z.string().regex(/^(SEC|UX|UI|CODE)-\d+$/),
  severity: SeveritySchema,
  title: z.string().min(1).max(200),
  detail: z.string(),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  suggestedFix: z.string().optional(),
  /** For example "injection", "a11y", "duplication". */
  category: z.string().optional(),
  /** File name of the screenshot the finding refers to (ui, ux). */
  screenshot: z.string().optional(),
  /** True when fixing this would change the approved scope; routed to the Supervisor. */
  scopeChange: z.boolean(),
};
export const FindingSchema = z.strictObject(findingShape);
export type Finding = z.infer<typeof FindingSchema>;

/** What a reviewer returns (wire schema): plain strict objects, no refinements, no defaults. */
export const ReviewerOutputSchema = z.strictObject({
  summary: z.string().min(1),
  findings: z.array(FindingSchema),
});
export type ReviewerOutput = z.infer<typeof ReviewerOutputSchema>;

/**
 * The reviewer wire schema sent to the engine (milestone 8 item 21): the finding title has no
 * length bound there, so an over-long title reaches the factory, which trims it to 200 before
 * `ReviewerOutputSchema` parses it.
 */
export const ReviewerOutputWireSchema = z.strictObject({
  summary: z.string().min(1),
  findings: z.array(z.strictObject({ ...findingShape, title: z.string().min(1) })),
});

/** `04-review/round-N/<reviewer>/review.json`, written for each reviewer with a clean context. */
export const ReviewSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  reviewer: ReviewerKindSchema,
  round: z.number().int().min(1),
  headSha: z.string(),
  status: z.enum(["completed", "skipped", "carried_forward"]),
  /** Why a review did not run, for example "no UI in this change". */
  statusReason: z.string().optional(),
  carriedFromRound: z.number().int().min(1).optional(),
  evidence: z.enum(["diff", "diff_and_screenshots"]),
  /** Provider and model live in meta.json, not here. */
  decidedBy: z.enum(["model", "rule"]),
  summary: z.string(),
  findings: z.array(FindingSchema),
});
export type Review = z.infer<typeof ReviewSchema>;

/** A review passes when it has no open critical or high findings. */
export function reviewPasses(review: Review): boolean {
  return !review.findings.some((f) => f.severity === "critical" || f.severity === "high");
}

/**
 * In-scope findings with severity `critical` or `high`. A finding is out of scope only when the
 * scope ruling says so; without a ruling every finding is in scope.
 */
export function blockingFindings(
  reviews: readonly Review[],
  ruling?: Pick<ScopeRuling, "rulings">,
): Finding[] {
  const outOfScope = new Set(
    (ruling?.rulings ?? []).filter((r) => r.ruling === "out_of_scope").map((r) => r.findingId),
  );
  return reviews.flatMap((r) =>
    r.findings.filter(
      (f) => (f.severity === "critical" || f.severity === "high") && !outOfScope.has(f.id),
    ),
  );
}
