import { z } from "zod";
import { BrainContradictionSchema, LanguageSchema } from "./analysis.js";
import { CaptureSchema, captureProblems } from "./captures.js";

const SensitiveAreaSchema = z.enum(["data_model", "auth", "payments"]);

export const AcceptanceCriterionSchema = z.object({
  id: z.string().regex(/^AC\d+$/),
  text: z.string().min(1),
  /** How the criterion is checked: a test, a screenshot, or a named manual check. */
  checkedBy: z.enum(["test", "screenshot", "manual"]),
  /** Analysis points this criterion covers. */
  pointIds: z.array(z.string()).default([]),
  /** The route a `screenshot` criterion is checked on; it must be in the spec's `captures`. */
  route: z.string().optional(),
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
  /** Routes the reviewers must see on screen (milestone 8 design item 1). */
  captures: z.array(CaptureSchema).default([]),
  sensitiveAreas: z.array(SensitiveAreaSchema).default([]),
  contradictsBrain: z.array(BrainContradictionSchema).default([]),
  language: LanguageSchema.optional(),
  /**
   * Written by code, never by the model (milestone 8 item 8): sensitive areas the plan declared
   * that no analysis point touching them and no affected file supports, with a note each.
   */
  droppedSensitiveAreas: z
    .array(z.strictObject({ area: SensitiveAreaSchema, note: z.string() }))
    .optional(),
});
export type Spec = z.infer<typeof SpecSchema>;

/** What the Product Supervisor returns in plan mode (wire schema). Code stamps the rest. */
export const SupervisorPlanOutputSchema = SpecSchema.omit({
  schemaVersion: true,
  taskId: true,
  droppedSensitiveAreas: true,
});
export type SupervisorPlanOutput = z.infer<typeof SupervisorPlanOutputSchema>;

/**
 * Semantic checks on a spec. Returns a list of problems (empty when valid). With `captures`, the
 * capture rules of milestone 8 (design items 1 and 2) apply too.
 */
export function validateSpec(
  spec: Pick<Spec, "acceptanceCriteria" | "increments"> & { captures?: Spec["captures"] },
): string[] {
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
  problems.push(...captureProblems(spec));
  return problems;
}

type FrozenSpec = Pick<Spec, "increments" | "acceptanceCriteria">;

/**
 * Pure (milestone 6 design 9.3). What an updated plan changed in the increments already built:
 * the first `builtCount` increments must come first, unchanged (id, title, criteria list), and no
 * criterion they list may be removed or reworded. Empty when the plan keeps them.
 */
export function frozenIncrementProblems(
  previous: FrozenSpec,
  next: FrozenSpec,
  builtCount: number,
): string[] {
  const problems: string[] = [];
  const built = previous.increments.slice(0, Math.max(0, builtCount));
  built.forEach((inc, i) => {
    const same = next.increments[i];
    if (same?.id !== inc.id) {
      const at = next.increments.findIndex((n) => n.id === inc.id);
      problems.push(
        at < 0
          ? `built increment ${inc.id} "${inc.title}" is missing; return it first and unchanged`
          : `built increment ${inc.id} moved to position ${at + 1}; keep it at position ${i + 1}`,
      );
      return;
    }
    if (same.title.trim() !== inc.title.trim()) {
      problems.push(`built increment ${inc.id} has another title; keep "${inc.title}"`);
    }
    if (same.criteria.join(",") !== inc.criteria.join(",")) {
      problems.push(
        `built increment ${inc.id} has another criteria list; keep ${inc.criteria.join(", ")}`,
      );
    }
  });
  const ids = new Set(built.flatMap((inc) => inc.criteria));
  for (const id of ids) {
    const before = previous.acceptanceCriteria.find((c) => c.id === id);
    if (!before) continue;
    const after = next.acceptanceCriteria.find((c) => c.id === id);
    if (!after) problems.push(`criterion ${id} of a built increment was removed; keep it`);
    else if (after.text.trim() !== before.text.trim()) {
      problems.push(`criterion ${id} of a built increment was reworded; keep its text`);
    }
  }
  return problems;
}

const lineSet = (lines: readonly string[]) =>
  [...new Set(lines.map((l) => l.trim()).filter((l) => l.length > 0))].sort().join("\n");

/**
 * Pure (milestone 6 design 9.3). Whether an updated plan changed the scope: `scope` or
 * `outOfScope` as sets of trimmed lines, the acceptance criteria (ids or texts), the number of
 * increments, the criteria list of an increment not built yet, `sensitiveAreas`, or `stack.name`.
 * A new description of an increment not built is not a scope change.
 */
export function specScopeChanged(
  previous: Pick<
    Spec,
    "scope" | "outOfScope" | "acceptanceCriteria" | "increments" | "sensitiveAreas" | "stack"
  >,
  next: Pick<
    Spec,
    "scope" | "outOfScope" | "acceptanceCriteria" | "increments" | "sensitiveAreas" | "stack"
  >,
  builtCount: number,
): boolean {
  if (lineSet(previous.scope) !== lineSet(next.scope)) return true;
  if (lineSet(previous.outOfScope) !== lineSet(next.outOfScope)) return true;
  const criteria = (s: Pick<Spec, "acceptanceCriteria">) =>
    s.acceptanceCriteria
      .map((c) => `${c.id}=${c.text.trim()}`)
      .sort()
      .join("\n");
  if (criteria(previous) !== criteria(next)) return true;
  if (previous.increments.length !== next.increments.length) return true;
  for (let i = Math.max(0, builtCount); i < previous.increments.length; i++) {
    if (previous.increments[i]?.criteria.join(",") !== next.increments[i]?.criteria.join(",")) {
      return true;
    }
  }
  if (lineSet(previous.sensitiveAreas) !== lineSet(next.sensitiveAreas)) return true;
  return previous.stack.name.trim() !== next.stack.name.trim();
}
