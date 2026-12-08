import { z } from "zod";

/** Why an agent step failed. The adapter sets it; `runMachine` decides retries from it alone. */
export const FAILURE_CAUSES = [
  "model_output",
  "tool_refused",
  "engine_config",
  "auth",
  "billing",
  "transient",
  "unknown",
] as const;
export const FailureCauseSchema = z.enum(FAILURE_CAUSES);
export type FailureCause = (typeof FAILURE_CAUSES)[number];

/** Causes no retry can fix: the step stops at once, with no retry and no fallback. */
export const NON_RETRYABLE: ReadonlySet<FailureCause> = new Set<FailureCause>([
  "tool_refused",
  "engine_config",
  "auth",
  "billing",
]);

/** Rule id of a denial that came from the engine's own permission mode, not from the factory guard. */
export const ENGINE_PERMISSION_RULE = "engine_permission";

const HINTS: Record<FailureCause, string> = {
  model_output:
    "The answer did not pass the factory's checks. Resume to retry, or add instructions for the agents.",
  tool_refused:
    "Not retried: a tool the step needs was refused. Retrying cannot succeed until the factory is updated.",
  engine_config:
    "Not retried: the engine rejected the factory's options before the first turn. Retrying cannot succeed until the factory is updated.",
  auth: "Not retried: the provider rejected the key. Run apptoria status to see which variable is used.",
  billing:
    "Not retried: the provider refused the request for billing or quota reasons. Check the account, then resume.",
  transient: "The provider or the network failed for a moment. Resume later to try again.",
  unknown:
    "The cause was not recognized. Check the step transcript in the run folder, then resume.",
};

/** One Operator-facing sentence per cause. */
export function failureHint(cause: FailureCause): string {
  return HINTS[cause];
}
