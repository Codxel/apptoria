import { RiskLevelSchema } from "@apptoria/core";
import { z } from "zod";

/**
 * What the risk classifier returns (wire schema). Registered and engine-tested now so milestone 4
 * starts from a proven schema; no call builder exists until then.
 */
export const RiskClassifierOutputSchema = z.strictObject({
  level: RiskLevelSchema,
  reasons: z.array(z.string()),
});
export type RiskClassifierOutput = z.infer<typeof RiskClassifierOutputSchema>;
