import { z } from "zod";

/** What the approver returns (wire schema): plain strict objects, no refinements, no defaults. */
export const ApproverOutputSchema = z.strictObject({
  decision: z.enum(["approve", "changes_requested"]),
  changes: z.array(z.strictObject({ findingId: z.string(), instruction: z.string().min(1) })),
  waived: z.array(z.strictObject({ findingId: z.string(), reason: z.string().min(1) })),
  reasoning: z.string().min(1),
});
export type ApproverOutput = z.infer<typeof ApproverOutputSchema>;

/** `05-approve/verdict-N.json`, written after consolidating the four reviews. */
export const VerdictSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: z.string(),
    /** The round limit is config (`limits.maxApprovalRounds`), not schema. */
    round: z.number().int().min(1),
    headSha: z.string(),
    decision: z.enum(["approve", "changes_requested"]),
    /**
     * `operator`: a change request from `apptoria reject` (milestone 3 design 3.4). `factory`: the
     * round a merge-time sync opened (milestone 7 design 6.4).
     */
    decidedBy: z.enum(["approver", "rule", "operator", "factory"]),
    /**
     * Prioritized changes for the builder, highest priority first. An Operator change request
     * has one change per paragraph of the comments and no `findingId`.
     */
    changes: z.array(
      z.object({
        findingId: z.string().optional(),
        instruction: z.string().min(1),
      }),
    ),
    waived: z.array(z.object({ findingId: z.string(), reason: z.string() })).default([]),
    /** Ids of findings the scope ruling moved to the backlog. */
    outOfScope: z.array(z.string()).default([]),
    reasoning: z.string(),
  })
  .refine((v) => v.decision === "approve" || v.changes.length > 0, {
    message: "changes_requested needs at least one change",
    path: ["changes"],
  });
export type Verdict = z.infer<typeof VerdictSchema>;
