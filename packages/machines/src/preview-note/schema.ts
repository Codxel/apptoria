import { z } from "zod";

/**
 * What the `previewNote` machine returns (wire schema, milestone 6 design 8.1); `previewNoteCall`
 * builds the call. It fits core's `PreviewNote`, which `renderWhatToTest` turns into the note.
 */
export const PreviewNoteOutputSchema = z.strictObject({
  /** One or two sentences: what this increment adds. */
  summary: z.string(),
  steps: z.array(
    z.strictObject({
      title: z.string(),
      action: z.string(),
      expected: z.string(),
      /** Acceptance criterion ids this step tries. */
      criteria: z.array(z.string()),
    }),
  ),
  /** What does not work yet. */
  limitations: z.array(z.string()),
});
export type PreviewNoteOutput = z.infer<typeof PreviewNoteOutputSchema>;
