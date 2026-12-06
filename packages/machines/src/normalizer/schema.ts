import { LanguageSchema } from "@apptoria/core";
import { z } from "zod";

/** What the normalizer returns (wire schema). */
export const NormalizerOutputSchema = z.strictObject({
  /** English title, at most 80 characters. */
  title: z.string().min(1).max(80),
  kind: z.enum(["feature", "bugfix", "chore", "new_project"]),
  /** Cleaned description in the original language, with every detail kept. */
  description: z.string().min(1),
  /** Language of the requester's text. */
  language: LanguageSchema,
});
export type NormalizerOutput = z.infer<typeof NormalizerOutputSchema>;
