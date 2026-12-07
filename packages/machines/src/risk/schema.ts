import { RiskLevelSchema } from "@apptoria/core";
import { z } from "zod";

/** What the risk classifier returns (wire schema); `riskClassifierCall` builds the call. */
export const RiskClassifierOutputSchema = z.strictObject({
  level: RiskLevelSchema,
  reasons: z.array(z.string()),
});
export type RiskClassifierOutput = z.infer<typeof RiskClassifierOutputSchema>;
