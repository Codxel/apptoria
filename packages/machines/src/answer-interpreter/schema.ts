import { z } from "zod";

/**
 * What the answer interpretation returns (wire schema, milestone 8 item 29): for each free text
 * answer, the option ids it chooses (possibly none) and the requester's own words that bind.
 * `answerInterpretationCall` builds the call.
 */
export const AnswerInterpretationOutputSchema = z.strictObject({
  answers: z.array(
    z.strictObject({
      id: z.string(),
      option_ids: z.array(z.string()),
      instruction: z.string(),
    }),
  ),
});
export type AnswerInterpretationOutput = z.infer<typeof AnswerInterpretationOutputSchema>;
