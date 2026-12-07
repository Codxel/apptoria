import { z } from "zod";

/**
 * `06-risk/decision.json` (latest) and one line per decision in `06-risk/decisions.jsonl`: what
 * the Operator decided about a reviewed change (milestone 3 design 3.4 and section 7). `risk` is
 * filled by the risk classifier in milestone 4; `merge` is set once the change is merged.
 */
export const OperatorDecisionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  decision: z.enum(["approved", "changes_requested"]),
  decidedBy: z.string().min(1),
  role: z.literal("operator"),
  decidedAt: z.iso.datetime(),
  /** The reviewed head of the task branch the decision is about. */
  headSha: z.string(),
  comments: z.string().optional(),
  risk: z.null(),
  merge: z
    .strictObject({
      baseBranch: z.string(),
      mergeSha: z.string(),
      strategy: z.literal("merge_commit"),
    })
    .optional(),
});
export type OperatorDecision = z.infer<typeof OperatorDecisionSchema>;
