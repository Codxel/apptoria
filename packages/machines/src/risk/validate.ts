import type { RiskClassifierOutput } from "./schema.js";

export const MIN_RISK_REASONS = 1;
export const MAX_RISK_REASONS = 8;
export const MAX_RISK_REASON_CHARS = 300;

/**
 * Semantic checks on the risk classifier's output (milestone 4 design 6.1): one to eight reasons,
 * each 1 to 300 characters. A rejected answer is retried once with these errors by `runMachine`.
 */
export function validateRiskOutput(output: RiskClassifierOutput): string[] {
  const errors: string[] = [];
  const count = output.reasons.length;
  if (count < MIN_RISK_REASONS) {
    errors.push("reasons must have at least one reason that names a file");
  } else if (count > MAX_RISK_REASONS) {
    errors.push(`reasons has ${count} entries; give at most ${MAX_RISK_REASONS}`);
  }
  output.reasons.forEach((reason, i) => {
    const length = reason.trim().length;
    if (length === 0) errors.push(`reasons[${i}] is empty`);
    else if (reason.length > MAX_RISK_REASON_CHARS) {
      errors.push(
        `reasons[${i}] has ${reason.length} characters; keep each reason to ${MAX_RISK_REASON_CHARS} or fewer`,
      );
    }
  });
  return errors;
}
