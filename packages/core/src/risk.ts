import { z } from "zod";

export const RISK_LEVELS = ["low", "medium", "high"] as const;
export const RiskLevelSchema = z.enum(RISK_LEVELS);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

/** Highest of the given levels. With no levels, the answer is `high` (fail closed). */
export function maxRisk(...levels: RiskLevel[]): RiskLevel {
  if (levels.length === 0) return "high";
  return levels.reduce((a, b) => (RISK_LEVELS.indexOf(b) > RISK_LEVELS.indexOf(a) ? b : a));
}

export const RiskAssessmentSchema = z.object({
  level: RiskLevelSchema,
  reasons: z.array(z.string()),
});
export type RiskAssessment = z.infer<typeof RiskAssessmentSchema>;

/** `risk.json`. The final level is always the maximum of rules and model (decision 0005). */
export const RiskSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: z.string(),
    rules: RiskAssessmentSchema,
    model: RiskAssessmentSchema,
    final: RiskLevelSchema,
  })
  .refine((r) => r.final === maxRisk(r.rules.level, r.model.level), {
    message: "final must equal the maximum of rules and model",
    path: ["final"],
  });
export type Risk = z.infer<typeof RiskSchema>;

/** Builds a `risk.json` record. The model can raise the level, never lower it. */
export function combineRisk(taskId: string, rules: RiskAssessment, model: RiskAssessment): Risk {
  return {
    schemaVersion: 1,
    taskId,
    rules,
    model,
    final: maxRisk(rules.level, model.level),
  };
}
