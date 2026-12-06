import { z } from "zod";

/** `verdict.json`, written by the approver after consolidating the four reviews. */
export const VerdictSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: z.string(),
    round: z.number().int().min(1).max(3),
    decision: z.enum(["approve", "changes_requested"]),
    /** Prioritized changes for the builder, highest priority first. */
    changes: z.array(
      z.object({
        findingId: z.string().optional(),
        instruction: z.string().min(1),
      }),
    ),
    reasoning: z.string(),
  })
  .refine((v) => v.decision === "approve" || v.changes.length > 0, {
    message: "changes_requested needs at least one change",
    path: ["changes"],
  });
export type Verdict = z.infer<typeof VerdictSchema>;
