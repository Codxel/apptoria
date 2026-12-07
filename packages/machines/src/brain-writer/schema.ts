import { ENTRY_KINDS, EvidenceSchema, LESSON_AUDIENCES } from "@apptoria/core";
import { z } from "zod";

/**
 * What the brain writer returns (wire schema, milestone 5 design 6.3). Plain strict objects: the
 * bounds of `ProposedEntrySchema` are checked by `validateBrainWriterOutput`, so a long title is
 * a validation error the model can fix on the retry rather than a parse failure.
 */
export const BrainWriterOutputSchema = z.strictObject({
  entries: z.array(
    z.strictObject({
      kind: z.enum(ENTRY_KINDS),
      scope: z.enum(["project", "factory"]),
      title: z.string(),
      tags: z.array(z.string()),
      context: z.string(),
      statement: z.string(),
      consequences: z.string(),
      appliesTo: z.array(z.enum(LESSON_AUDIENCES)),
      evidence: z.array(EvidenceSchema),
      /** A brain path, or "". */
      supersedes: z.string(),
    }),
  ),
  /** Candidates the brain already covers, so the reason is on record. */
  covered: z.array(z.strictObject({ subject: z.string(), path: z.string() })),
  summary: z.string(),
});
export type BrainWriterOutput = z.infer<typeof BrainWriterOutputSchema>;
export type BrainWriterEntry = BrainWriterOutput["entries"][number];
