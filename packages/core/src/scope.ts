import { z } from "zod";
import { ReviewerKindSchema, SeveritySchema } from "./review.js";

/** What the Supervisor returns in scope mode (wire schema). */
export const ScopeRulingOutputSchema = z.strictObject({
  rulings: z.array(
    z.strictObject({
      findingId: z.string(),
      ruling: z.enum(["in_scope", "out_of_scope"]),
      reason: z.string().min(1),
      backlog: z
        .strictObject({ title: z.string().min(1).max(200), description: z.string().min(1) })
        .optional(),
    }),
  ),
});
export type ScopeRulingOutput = z.infer<typeof ScopeRulingOutputSchema>;

/** `05-approve/round-N/scope-ruling.json`. */
export const ScopeRulingSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  round: z.number().int().min(1),
  rulings: z.array(
    z.strictObject({
      findingId: z.string(),
      ruling: z.enum(["in_scope", "out_of_scope"]),
      reason: z.string(),
      decidedBy: z.enum(["supervisor", "rule"]),
    }),
  ),
});
export type ScopeRuling = z.infer<typeof ScopeRulingSchema>;

/** One line of `backlog.jsonl`: an out-of-scope finding a future task could start from. */
export const BacklogNoteSchema = z.strictObject({
  schemaVersion: z.literal(1),
  at: z.iso.datetime(),
  taskId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  round: z.number().int(),
  findingId: z.string(),
  reviewer: ReviewerKindSchema,
  severity: SeveritySchema,
  title: z.string(),
  description: z.string(),
});
export type BacklogNote = z.infer<typeof BacklogNoteSchema>;
