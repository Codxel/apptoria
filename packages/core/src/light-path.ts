import { z } from "zod";
import { SupervisorAnalyzeOutputSchema, SupervisorAnalyzeWireSchema } from "./analysis-output.js";
import { touchedSensitiveAreas } from "./sensitive-paths.js";
import { SupervisorPlanOutputSchema } from "./spec.js";
import type { Task } from "./task.js";

/**
 * The light analysis and plan for small tasks (milestone 8 item 18): one supervisor call returns
 * the analysis and the plan together. Everything here is pure.
 */

/** A feature description under this many characters, with no attachment, counts as small. */
export const LIGHT_MAX_DESCRIPTION_CHARS = 600;
/** More increments than this falls back to the full path. */
export const LIGHT_MAX_INCREMENTS = 3;
/** More affected files than this falls back to the full path. */
export const LIGHT_MAX_AFFECTED_FILES = 20;

/** What the supervisor returns in light mode (wire schema): the two existing ones, nested. */
export const SupervisorLightWireSchema = z.strictObject({
  analysis: SupervisorAnalyzeWireSchema,
  plan: SupervisorPlanOutputSchema,
});

export const SupervisorLightOutputSchema = z.strictObject({
  analysis: SupervisorAnalyzeOutputSchema,
  plan: SupervisorPlanOutputSchema,
});
export type SupervisorLightOutput = z.infer<typeof SupervisorLightOutputSchema>;

/**
 * Whether a task takes the light path: `supervisor.lightPath` is on, the product already has
 * code, and the task is a bugfix or a chore, or a feature whose description is under 600
 * characters with no attachment. `new_project` and `brain` never do. Returns why not otherwise.
 */
export function lightPathEligibility(
  task: Pick<Task, "kind" | "description" | "attachments">,
  input: { enabled: boolean; hasCode: boolean },
): { eligible: true } | { eligible: false; reason: string } {
  if (!input.enabled) return { eligible: false, reason: "supervisor.lightPath is false" };
  if (task.kind === "new_project" || task.kind === "brain") {
    return { eligible: false, reason: `a ${task.kind} task takes the full path` };
  }
  if (!input.hasCode) return { eligible: false, reason: "the product has no code yet" };
  if (task.kind === "bugfix" || task.kind === "chore") return { eligible: true };
  if (task.attachments.length > 0) {
    return { eligible: false, reason: "the feature has attachments" };
  }
  if (task.description.length >= LIGHT_MAX_DESCRIPTION_CHARS) {
    return {
      eligible: false,
      reason: `the feature description has ${LIGHT_MAX_DESCRIPTION_CHARS} characters or more`,
    };
  }
  return { eligible: true };
}

/**
 * The last analysis round whose questions the light path asks itself. From round 3 on, the full
 * analysis runs with its closing rule.
 */
export const LIGHT_LAST_QUESTION_ROUND = 2;

/**
 * Why a light answer cannot stand and the full path runs instead, before any build: a question
 * for the requester, a point that touches a sensitive area, a brain contradiction, more than 3
 * increments, or more than 20 affected files. Empty when the light answer stands.
 */
export function lightFallbackReasons(output: SupervisorLightOutput): string[] {
  const n = output.analysis.questions.length;
  const questions = n > 0 ? [`${n} question${n === 1 ? "" : "s"} for the requester`] : [];
  return [...questions, ...lightPlanReasons(output)];
}

/**
 * The fallback reasons other than questions: a point that touches a sensitive area, a brain
 * contradiction, or a plan over the light limits. Questions alone do not throw the light analysis
 * away: they are asked from it, and the answers come back to a light call.
 */
export function lightPlanReasons(output: SupervisorLightOutput): string[] {
  const reasons: string[] = [];
  const { analysis, plan } = output;
  const touched = touchedSensitiveAreas(analysis.points);
  if (touched.size > 0) {
    reasons.push(`a point touches a sensitive area (${[...touched].sort().join(", ")})`);
  }
  if (
    analysis.points.some((p) => p.contradictsBrain !== undefined) ||
    plan.contradictsBrain.length > 0
  ) {
    reasons.push("a contradiction with the brain");
  }
  if (plan.increments.length > LIGHT_MAX_INCREMENTS) {
    reasons.push(`${plan.increments.length} increments (at most ${LIGHT_MAX_INCREMENTS})`);
  }
  if (plan.affectedFiles.length > LIGHT_MAX_AFFECTED_FILES) {
    reasons.push(
      `${plan.affectedFiles.length} affected files (at most ${LIGHT_MAX_AFFECTED_FILES})`,
    );
  }
  return reasons;
}

export const LIGHT_STATUSES = [
  /** The light answer stood: the analysis and the plan were written from it. */
  "applied",
  /** The light answer had a fallback reason: the full path runs. */
  "fallback",
  /** The light call did not give a usable answer: the full path runs. */
  "failed",
  /**
   * The light answer had questions: they were asked from it, its analysis is round `round`, and
   * the answers go back to a light call (decision of the repeat trial: the light work is kept).
   */
  "questions",
  /** The light analysis says there is nothing to change: the task closes without a plan. */
  "nothing_to_change",
] as const;

/** `01-spec/light/light.json`: what the light path did for a task. */
export const LightRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  status: z.enum(LIGHT_STATUSES),
  reasons: z.array(z.string()),
  /** The analysis round the light answer was for. Absent in records of round 1 before this. */
  round: z.number().int().min(1).optional(),
  projectMap: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type LightRecord = z.infer<typeof LightRecordSchema>;
