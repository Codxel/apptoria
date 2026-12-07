/** Sensitive areas a spec or a plan can declare. */
export type SensitiveArea = "data_model" | "auth" | "payments";

/**
 * Code patterns on file paths (with `/` separators). They can only add reasons, never remove one.
 * Used by plan approval (orchestrator `approval-rules.ts`) and by the risk rules
 * (`risk-rules.ts`), so a path that makes a plan need approval is always high risk.
 */
export const SENSITIVE_PATH_PATTERNS: Record<SensitiveArea, RegExp[]> = {
  data_model: [/(^|\/)(migrations?|prisma|drizzle)\//i, /schema\.(prisma|sql)$/i, /\.sql$/i],
  auth: [/(auth|login|session|password|oauth|jwt)/i],
  payments: [/(payment|billing|invoice|stripe|checkout)/i],
};
