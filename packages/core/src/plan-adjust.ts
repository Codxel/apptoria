import { z } from "zod";
import { CaptureSchema } from "./captures.js";
import { frozenIncrementProblems, type Spec, specScopeChanged, validateSpec } from "./spec.js";

/**
 * The bounded replan for preview feedback (milestone 8 item 20): one supervisor call that may add
 * at most 2 increments with their criteria, or edit increments not built yet, and nothing else.
 * When the feedback needs more, the answer says so and the full plan step runs. Pure.
 */

/** Most increments one adjust adds. */
export const MAX_ADJUST_NEW_INCREMENTS = 2;

const AdjustCriterionSchema = z.strictObject({
  id: z.string().regex(/^AC\d+$/),
  text: z.string().min(1),
  checkedBy: z.enum(["test", "screenshot", "manual"]),
  pointIds: z.array(z.string()),
  /** A route that is in `captures` for a screenshot criterion, or "". */
  route: z.string(),
});

const AdjustIncrementSchema = z.strictObject({
  id: z.string().regex(/^I\d+$/),
  title: z.string().min(1),
  description: z.string().min(1),
  criteria: z.array(z.string()).min(1),
});

/** What the supervisor returns in adjust mode (wire schema). */
export const SupervisorAdjustOutputSchema = z.strictObject({
  /** True when the feedback changes the scope beyond what an adjust may do. */
  needsFullReplan: z.boolean(),
  /** Internal: what changed and why, or why a full replan is needed. */
  reason: z.string().min(1),
  /** New increments after the last one, at most 2, ids continuing the numbering. */
  newIncrements: z.array(AdjustIncrementSchema),
  /** The criteria the new increments list that the plan does not have yet. */
  newCriteria: z.array(AdjustCriterionSchema),
  /** Increments not built yet with a new title, description, or criteria list. */
  editedIncrements: z.array(AdjustIncrementSchema),
  /** The whole list, as in the plan. */
  affectedFiles: z.array(z.string()),
  /** The whole list, as in the plan. */
  captures: z.array(
    z.strictObject({
      route: z.string().min(1),
      viewport: z.enum(["desktop", "mobile", "both"]),
      note: z.string(),
    }),
  ),
});
export type SupervisorAdjustOutput = z.infer<typeof SupervisorAdjustOutputSchema>;

/**
 * The spec with an adjust applied, and the problems that make it unusable: more than 2 new
 * increments, an edit of a built increment, unknown or repeated ids, a change of a built
 * increment or of its criteria (`frozenIncrementProblems`), or a spec that breaks the spec rules.
 * Goal, stack, scope, out of scope, and the sensitive areas are copied from `spec`.
 */
export function applyAdjust(
  spec: Spec,
  output: SupervisorAdjustOutput,
  builtCount: number,
): { spec: Spec; problems: string[] } {
  const problems: string[] = [];
  const built = new Set(spec.increments.slice(0, builtCount).map((i) => i.id));
  const known = new Set(spec.increments.map((i) => i.id));
  if (output.newIncrements.length > MAX_ADJUST_NEW_INCREMENTS) {
    problems.push(
      `${output.newIncrements.length} new increments; an adjust adds at most ${MAX_ADJUST_NEW_INCREMENTS}`,
    );
  }
  const edits = new Map<string, SupervisorAdjustOutput["editedIncrements"][number]>();
  for (const edit of output.editedIncrements) {
    if (built.has(edit.id)) problems.push(`increment ${edit.id} is built; it cannot be edited`);
    else if (!known.has(edit.id)) problems.push(`increment ${edit.id} is not in the plan`);
    else if (edits.has(edit.id)) problems.push(`increment ${edit.id} is edited more than once`);
    edits.set(edit.id, edit);
  }
  const last = Math.max(0, ...spec.increments.map((i) => Number(i.id.slice(1))));
  output.newIncrements.forEach((inc, i) => {
    if (known.has(inc.id)) problems.push(`new increment ${inc.id} is already in the plan`);
    else if (Number(inc.id.slice(1)) !== last + i + 1) {
      problems.push(`new increment ${inc.id} must be I${last + i + 1}`);
    }
  });
  const criterionIds = new Set(spec.acceptanceCriteria.map((c) => c.id));
  for (const c of output.newCriteria) {
    if (criterionIds.has(c.id)) problems.push(`new criterion ${c.id} is already in the plan`);
    criterionIds.add(c.id);
  }
  const next: Spec = {
    ...spec,
    acceptanceCriteria: [
      ...spec.acceptanceCriteria,
      ...output.newCriteria.map((c) => ({
        id: c.id,
        text: c.text,
        checkedBy: c.checkedBy,
        pointIds: [...c.pointIds],
        ...(c.route !== "" ? { route: c.route } : {}),
      })),
    ],
    increments: [
      ...spec.increments.map((inc) => {
        const edit = edits.get(inc.id);
        if (!edit || built.has(inc.id)) return inc;
        return {
          ...inc,
          title: edit.title,
          description: edit.description,
          criteria: [...edit.criteria],
        };
      }),
      ...output.newIncrements.map((inc) => ({
        id: inc.id,
        title: inc.title,
        description: inc.description,
        criteria: [...inc.criteria],
        usable: true,
      })),
    ],
    affectedFiles: [...output.affectedFiles],
    captures: output.captures.flatMap((c) => {
      const parsed = CaptureSchema.safeParse({
        route: c.route,
        viewport: c.viewport,
        ...(c.note !== "" ? { note: c.note } : {}),
      });
      if (!parsed.success) {
        problems.push(`capture ${c.route} is not valid`);
        return [];
      }
      return [parsed.data];
    }),
  };
  problems.push(...frozenIncrementProblems(spec, next, builtCount));
  problems.push(...validateSpec(next));
  return { spec: next, problems };
}

/** Whether an adjusted spec changed the scope (it always does when it adds an increment). */
export function adjustChangedScope(before: Spec, after: Spec, builtCount: number): boolean {
  return specScopeChanged(before, after, builtCount);
}

export const ADJUST_STATUSES = [
  /** The adjusted plan replaced the plan. */
  "applied",
  /** The supervisor said the feedback needs the full plan step. */
  "full_replan",
  /** No usable answer (it failed the checks twice, or the call failed): the full plan step runs. */
  "failed",
] as const;

/** `01-spec/adjust/v<N>/adjust.json`: the bounded replan of plan version N for some feedback. */
export const PlanAdjustRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  planVersion: z.number().int().min(1),
  /** The feedback entries it took, `P1/F1`. */
  refs: z.array(z.string()),
  builtCount: z.number().int().min(0),
  status: z.enum(ADJUST_STATUSES),
  /** The supervisor's reason, or why the full plan step runs. Internal. */
  reason: z.string().optional(),
  createdAt: z.iso.datetime(),
});
export type PlanAdjustRecord = z.infer<typeof PlanAdjustRecordSchema>;
