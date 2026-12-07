import { z } from "zod";
import { BrainContradictionSchema, LanguageSchema } from "./analysis.js";

export const AcceptanceCriterionSchema = z.object({
  id: z.string().regex(/^AC\d+$/),
  text: z.string().min(1),
  /** How the criterion is checked: a test, a screenshot, or a named manual check. */
  checkedBy: z.enum(["test", "screenshot", "manual"]),
  /** Analysis points this criterion covers. */
  pointIds: z.array(z.string()).default([]),
});

export const IncrementSchema = z.object({
  id: z.string().regex(/^I\d+$/),
  title: z.string().min(1),
  /** Acceptance criteria this increment satisfies. */
  criteria: z.array(z.string()).min(1),
  usable: z.boolean(),
  /** What to build in this increment. */
  description: z.string().optional(),
});

/** Machine-readable form of `spec.md`, written by the Product Supervisor in plan mode. */
export const SpecSchema = z.object({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  goal: z.string().min(1),
  stack: z.object({ name: z.string().min(1), reason: z.string().min(1) }),
  scope: z.array(z.string()).min(1),
  outOfScope: z.array(z.string()),
  acceptanceCriteria: z.array(AcceptanceCriterionSchema).min(1),
  increments: z.array(IncrementSchema).min(1),
  affectedFiles: z.array(z.string()),
  sensitiveAreas: z.array(z.enum(["data_model", "auth", "payments"])).default([]),
  contradictsBrain: z.array(BrainContradictionSchema).default([]),
  language: LanguageSchema.optional(),
});
export type Spec = z.infer<typeof SpecSchema>;

/** What the Product Supervisor returns in plan mode (wire schema). Code stamps the rest. */
export const SupervisorPlanOutputSchema = SpecSchema.omit({ schemaVersion: true, taskId: true });
export type SupervisorPlanOutput = z.infer<typeof SupervisorPlanOutputSchema>;

/** Semantic checks on a spec. Returns a list of problems (empty when valid). */
export function validateSpec(spec: Pick<Spec, "acceptanceCriteria" | "increments">): string[] {
  const problems: string[] = [];
  const criterionIds = spec.acceptanceCriteria.map((c) => c.id);
  if (new Set(criterionIds).size !== criterionIds.length) {
    problems.push("acceptance criterion ids must be unique");
  }
  const incrementIds = spec.increments.map((i) => i.id);
  if (new Set(incrementIds).size !== incrementIds.length) {
    problems.push("increment ids must be unique");
  }
  const numbers = incrementIds.map((id) => Number(id.slice(1)));
  if (numbers.some((n, i) => i > 0 && n <= (numbers[i - 1] ?? 0))) {
    problems.push("increment ids must be in build order (I1, I2, ...)");
  }
  const covered = new Set<string>();
  for (const increment of spec.increments) {
    for (const id of increment.criteria) {
      if (!criterionIds.includes(id))
        problems.push(`${increment.id} lists unknown criterion ${id}`);
      covered.add(id);
    }
  }
  for (const id of criterionIds) {
    if (!covered.has(id)) problems.push(`${id} is not covered by any increment`);
  }
  return problems;
}
