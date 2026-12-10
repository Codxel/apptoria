import { z } from "zod";

export const RISK_LEVELS = ["low", "medium", "high"] as const;
export const RiskLevelSchema = z.enum(RISK_LEVELS);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

/** Highest of the given levels. With no levels, the answer is `high` (fail closed). */
export function maxRisk(...levels: RiskLevel[]): RiskLevel {
  if (levels.length === 0) return "high";
  return levels.reduce((a, b) => (RISK_LEVELS.indexOf(b) > RISK_LEVELS.indexOf(a) ? b : a));
}

/**
 * Risk settings (milestone 4 design 3.5). `risk` in the factory config overrides them; automatic
 * merge also needs the environment, the product, and the task to agree.
 */
export const RISK_DEFAULTS = {
  autoMerge: true,
  skipModelWhenRulesHigh: true,
  installHook: true,
  maxPatchChars: 100_000,
  mediumLines: 400,
  mediumFiles: 15,
  boundedMediumAutoMerge: true,
} as const;

export const RiskAssessmentSchema = z.object({
  level: RiskLevelSchema,
  reasons: z.array(z.string()),
});
export type RiskAssessment = z.infer<typeof RiskAssessmentSchema>;

/** One rule that matched (milestone 4 design section 5). */
export const RiskRuleHitSchema = z.strictObject({
  /** "H1", "M3", ... */
  rule: z.string(),
  level: RiskLevelSchema,
  /** One sentence, written by code. */
  reason: z.string(),
  /** First matching paths. */
  files: z.array(z.string()).max(10),
});
export type RiskRuleHit = z.infer<typeof RiskRuleHitSchema>;

export const RISK_MODEL_STATUSES = [
  "classified",
  "skipped_rules_high",
  "skipped_budget",
  "failed",
  "not_run",
] as const;

/** What the classifier answered, or why it did not answer. */
export const RiskModelResultSchema = z.strictObject({
  status: z.enum(RISK_MODEL_STATUSES),
  /** Only when classified. */
  level: RiskLevelSchema.optional(),
  /** The model's reasons, or one sentence on why it did not run. */
  reasons: z.array(z.string()),
});
export type RiskModelResult = z.infer<typeof RiskModelResultSchema>;

/** The level the model result counts as. Anything but a real answer fails closed. */
export function effectiveModelLevel(model: RiskModelResult, rulesLevel: RiskLevel): RiskLevel {
  switch (model.status) {
    case "classified":
      return model.level ?? "high";
    case "skipped_rules_high":
      // The rules are already high.
      return "high";
    case "not_run":
      // The Operator decided before classification (milestone 4 design 7.4).
      return rulesLevel;
    default:
      // skipped_budget, failed
      return "high";
  }
}

/**
 * `06-risk/risk.json`. The final level is always the maximum of rules and model (decision 0005),
 * where the model counts as `effectiveModelLevel`.
 */
export const RiskSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    taskId: z.string(),
    round: z.number().int().min(1),
    headSha: z.string(),
    baseSha: z.string(),
    rulesVersion: z.number().int().min(1),
    rules: z.strictObject({
      level: RiskLevelSchema,
      reasons: z.array(z.string()),
      hits: z.array(RiskRuleHitSchema),
    }),
    model: RiskModelResultSchema,
    final: RiskLevelSchema,
    stats: z.strictObject({
      files: z.number().int(),
      additions: z.number().int(),
      deletions: z.number().int(),
      patchTruncated: z.boolean(),
    }),
    classifiedAt: z.iso.datetime(),
  })
  .refine((r) => r.final === maxRisk(r.rules.level, effectiveModelLevel(r.model, r.rules.level)), {
    message: "final must equal the maximum of rules and model",
    path: ["final"],
  });
export type Risk = z.infer<typeof RiskSchema>;

/** Builds a `risk.json` record. The model can raise the level, never lower it. */
export function combineRisk(parts: Omit<Risk, "final">): Risk {
  return {
    ...parts,
    final: maxRisk(parts.rules.level, effectiveModelLevel(parts.model, parts.rules.level)),
  };
}
