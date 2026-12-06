import { z } from "zod";

export const AcceptanceCriterionSchema = z.object({
  id: z.string().regex(/^AC\d+$/),
  text: z.string().min(1),
  /** How the criterion is checked: a test, a screenshot, or a named manual check. */
  checkedBy: z.enum(["test", "screenshot", "manual"]),
});

export const IncrementSchema = z.object({
  id: z.string().regex(/^I\d+$/),
  title: z.string().min(1),
  /** Acceptance criteria this increment satisfies. */
  criteria: z.array(z.string()).min(1),
  usable: z.boolean(),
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
});
export type Spec = z.infer<typeof SpecSchema>;
