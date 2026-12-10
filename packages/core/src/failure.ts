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

/**
 * Milestone 8 item 34: failures caused by the factory itself, not by an agent or the product.
 * Code sets one of these as the record's `code`; the class is then `factory_defect`.
 *
 * - `kept_result_rejected`: a step failed although its agent had produced a valid result.
 * - `refusal_now_allowed`: a tool refusal that the current tool rules allow.
 * - `capture_failed`: the screenshot capture could not run.
 * - `budget_cut`: a step was cut by the task budget while it ran (the reserve was too small).
 * - `plan_path_rule`: a plan was rejected for a path rule.
 */
export const FACTORY_DEFECT_CODES = [
  "kept_result_rejected",
  "refusal_now_allowed",
  "capture_failed",
  "budget_cut",
  "plan_path_rule",
] as const;
export type FactoryDefectCode = (typeof FACTORY_DEFECT_CODES)[number];

/** A plan error of the path rules (`affectedFiles[2] "../x": ...`). */
const PLAN_PATH_ERROR = /^affectedFiles\[\d+\]/;

/**
 * Pure (milestone 8 item 34). The factory defect code of a failure that code can classify, or
 * undefined. A capture failure and a budget cut are named by the caller; this decides the cases
 * that follow from a failed step.
 */
export function factoryDefectCode(input: {
  kind: string;
  machine?: string;
  /** The failed step's result (`budget_exceeded`, `invalid_output`, ...). */
  result?: string;
  /** The step's errors, first one first. */
  errors?: readonly string[];
  /** The agent produced a structurally valid final result in this step. */
  validResultSeen?: boolean;
}): FactoryDefectCode | undefined {
  if (input.kind !== "step_failed") return undefined;
  if (input.result === "budget_exceeded") return "budget_cut";
  if (input.validResultSeen === true) return "kept_result_rejected";
  if (input.machine === "supervisor" && (input.errors ?? []).some((e) => PLAN_PATH_ERROR.test(e))) {
    return "plan_path_rule";
  }
  return undefined;
}
