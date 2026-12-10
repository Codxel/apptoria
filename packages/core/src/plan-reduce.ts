import { z } from "zod";
import type { Capture } from "./captures.js";
import { type Spec, validateSpec } from "./spec.js";

/**
 * `apptoria resume T-NNNN --reduce-scope "<text>"` (decision 0030): the Operator makes the
 * approved plan of a stopped task smaller. One supervisor call proposes the reduced plan; the
 * rules below are checked in code, not only asked for in the prompt: the increments already
 * built are frozen, the others may only be dropped or shrunk, and nothing is added. Pure.
 */

const ReduceIncrementSchema = z.strictObject({
  id: z.string().regex(/^I\d+$/),
  title: z.string().min(1),
  /** What to build; "" when the plan had none. */
  description: z.string(),
  criteria: z.array(z.string()).min(1),
});

const ReduceCriterionSchema = z.strictObject({
  id: z.string().regex(/^AC\d+$/),
  text: z.string().min(1),
});

/** What the supervisor returns in reduce mode (wire schema): every list whole, as kept. */
export const SupervisorReduceOutputSchema = z.strictObject({
  /** Internal: what was dropped or shrunk and why. */
  reason: z.string().min(1),
  /** The increments kept, in plan order: the built ones first and unchanged. */
  increments: z.array(ReduceIncrementSchema).min(1),
  /** The acceptance criteria the kept increments list. */
  acceptanceCriteria: z.array(ReduceCriterionSchema).min(1),
  /** The scope lines kept, word for word. */
  scope: z.array(z.string()).min(1),
  /** Every out-of-scope line of the plan, plus lines for what is now left out. */
  outOfScope: z.array(z.string()),
  /** The files still expected to change: a subset of the plan's list. */
  affectedFiles: z.array(z.string()),
  /** The routes still captured: a subset of the plan's list. */
  captures: z.array(
    z.strictObject({
      route: z.string().min(1),
      viewport: z.enum(["desktop", "mobile", "both"]),
      note: z.string(),
    }),
  ),
});
export type SupervisorReduceOutput = z.infer<typeof SupervisorReduceOutputSchema>;

/** An increment not built that the reduction kept with fewer or narrower criteria. */
export type ShrunkIncrement = {
  id: string;
  title: string;
  /** Criteria the increment no longer lists. */
  removedCriteria: string[];
  /** Criteria it still lists whose text was narrowed. */
  narrowedCriteria: string[];
};

export type ReduceResult = {
  spec: Spec;
  problems: string[];
  /** Increments not built that the reduction removed. */
  dropped: { id: string; title: string }[];
  shrunk: ShrunkIncrement[];
  /** Criteria no kept increment lists any more. */
  droppedCriteria: string[];
};

const trimmed = (s: string | undefined) => (s ?? "").trim();
const captureKey = (c: Pick<Capture, "route" | "viewport">) => `${c.route} ${c.viewport}`;

/**
 * The spec with a reduction applied, what it dropped and shrunk, and the rules it breaks (empty
 * when it may stand):
 *
 * - The first `builtCount` increments come first, unchanged (id, title, description, criteria),
 *   and the criteria they list keep their text.
 * - Every other increment is one of the plan's increments not built, in plan order, listing a
 *   subset of its criteria; a criterion it keeps may be narrowed (new text), never added.
 * - No new increment, no new criterion, no new scope line, no new affected file, no new capture,
 *   and every out-of-scope line of the plan stays.
 * - Something is actually reduced, and the result passes the spec rules.
 *
 * Goal, stack, sensitive areas, and brain contradictions are copied from `spec`; checkedBy,
 * pointIds, and route of each criterion and `usable` of each increment come from `spec` too.
 */
export function applyReduce(
  spec: Spec,
  output: SupervisorReduceOutput,
  builtCount: number,
): ReduceResult {
  const problems: string[] = [];
  const built = spec.increments.slice(0, Math.max(0, builtCount));
  const byId = new Map(spec.increments.map((inc, i) => [inc.id, { inc, index: i }]));
  const criteria = new Map(spec.acceptanceCriteria.map((c) => [c.id, c]));
  const frozenCriteria = new Set(built.flatMap((inc) => inc.criteria));

  // Built increments: first and unchanged.
  built.forEach((inc, i) => {
    const same = output.increments[i];
    if (same?.id !== inc.id) {
      problems.push(
        `built increment ${inc.id} "${inc.title}" must come at position ${i + 1}, unchanged`,
      );
      return;
    }
    if (trimmed(same.title) !== trimmed(inc.title)) {
      problems.push(`built increment ${inc.id} has another title; keep "${inc.title}"`);
    }
    if (trimmed(same.description) !== trimmed(inc.description)) {
      problems.push(`built increment ${inc.id} has another description; keep it as it is`);
    }
    if (same.criteria.join(",") !== inc.criteria.join(",")) {
      problems.push(
        `built increment ${inc.id} has another criteria list; keep ${inc.criteria.join(", ")}`,
      );
    }
  });

  // Increments not built: known, in order, criteria only removed.
  const seen = new Set<string>();
  let lastIndex = built.length - 1;
  for (const inc of output.increments.slice(built.length)) {
    const known = byId.get(inc.id);
    if (seen.has(inc.id)) problems.push(`increment ${inc.id} appears more than once`);
    seen.add(inc.id);
    if (!known) {
      problems.push(`increment ${inc.id} is not in the plan; a reduction adds no increment`);
      continue;
    }
    if (known.index < built.length) {
      problems.push(`built increment ${inc.id} must come at position ${known.index + 1}`);
      continue;
    }
    if (known.index <= lastIndex) {
      problems.push(`increment ${inc.id} is out of plan order; keep the plan's order`);
    }
    lastIndex = Math.max(lastIndex, known.index);
    for (const id of inc.criteria) {
      if (!known.inc.criteria.includes(id)) {
        problems.push(
          `increment ${inc.id} lists ${id}, which it did not list before; a reduction only removes criteria`,
        );
      }
    }
  }

  // Criteria: known, frozen ones unchanged.
  const outCriteria = new Map<string, string>();
  for (const c of output.acceptanceCriteria) {
    if (outCriteria.has(c.id)) problems.push(`criterion ${c.id} appears more than once`);
    outCriteria.set(c.id, c.text);
    const before = criteria.get(c.id);
    if (!before) {
      problems.push(`criterion ${c.id} is not in the plan; a reduction adds no criterion`);
    } else if (frozenCriteria.has(c.id) && trimmed(c.text) !== trimmed(before.text)) {
      problems.push(`criterion ${c.id} belongs to a built increment; keep its text`);
    }
  }
  for (const id of frozenCriteria) {
    if (!outCriteria.has(id)) {
      problems.push(`criterion ${id} belongs to a built increment; keep it`);
    }
  }

  // Lists that may only shrink, and out of scope that may only grow.
  const oldScope = new Set(spec.scope.map(trimmed));
  for (const line of output.scope) {
    if (!oldScope.has(trimmed(line))) {
      problems.push(`scope line "${line}" is not in the plan; keep scope lines word for word`);
    }
  }
  const newOut = new Set(output.outOfScope.map(trimmed));
  for (const line of spec.outOfScope) {
    if (!newOut.has(trimmed(line))) problems.push(`out-of-scope line "${line}" must stay`);
  }
  const oldFiles = new Set(spec.affectedFiles);
  for (const file of output.affectedFiles) {
    if (!oldFiles.has(file)) {
      problems.push(`affected file ${file} is not in the plan; a reduction adds no file`);
    }
  }
  const oldCaptures = new Map(spec.captures.map((c) => [captureKey(c), c]));
  const captures: Capture[] = [];
  for (const c of output.captures) {
    const before = oldCaptures.get(captureKey(c));
    if (!before) {
      problems.push(`capture ${c.route} (${c.viewport}) is not in the plan; a reduction adds none`);
      continue;
    }
    captures.push(before);
  }

  const next: Spec = {
    ...spec,
    scope: output.scope.map((l) => l.trim()),
    outOfScope: output.outOfScope.map((l) => l.trim()),
    acceptanceCriteria: output.acceptanceCriteria.flatMap((c) => {
      const before = criteria.get(c.id);
      if (!before) return [];
      return [{ ...before, text: frozenCriteria.has(c.id) ? before.text : c.text.trim() }];
    }),
    increments: output.increments.flatMap((inc, i) => {
      const known = byId.get(inc.id);
      if (!known) return [];
      if (i < built.length) return [known.inc];
      const description = inc.description.trim();
      return [
        {
          ...known.inc,
          title: inc.title.trim(),
          ...(description !== "" ? { description } : {}),
          criteria: [...inc.criteria],
        },
      ];
    }),
    affectedFiles: [...output.affectedFiles],
    captures,
  };
  if (next.increments.length > 0) problems.push(...validateSpec(next));

  const kept = new Set(next.increments.map((i) => i.id));
  const dropped = spec.increments
    .slice(built.length)
    .filter((inc) => !kept.has(inc.id))
    .map((inc) => ({ id: inc.id, title: inc.title }));
  const nextCriteria = new Map(next.acceptanceCriteria.map((c) => [c.id, c]));
  const shrunk: ShrunkIncrement[] = [];
  for (const inc of next.increments.slice(built.length)) {
    const before = byId.get(inc.id)?.inc;
    if (!before) continue;
    const removedCriteria = before.criteria.filter((id) => !inc.criteria.includes(id));
    const narrowedCriteria = inc.criteria.filter(
      (id) => trimmed(nextCriteria.get(id)?.text) !== trimmed(criteria.get(id)?.text),
    );
    if (removedCriteria.length > 0 || narrowedCriteria.length > 0) {
      shrunk.push({ id: inc.id, title: before.title, removedCriteria, narrowedCriteria });
    }
  }
  const droppedCriteria = spec.acceptanceCriteria
    .map((c) => c.id)
    .filter((id) => !nextCriteria.has(id));
  const reduced =
    dropped.length > 0 ||
    shrunk.length > 0 ||
    droppedCriteria.length > 0 ||
    next.scope.length < spec.scope.length ||
    next.affectedFiles.length < spec.affectedFiles.length ||
    next.captures.length < spec.captures.length ||
    newOut.size > new Set(spec.outOfScope.map(trimmed)).size;
  if (!reduced) {
    problems.push("nothing was dropped or shrunk; the reduced plan must leave something out");
  }
  return { spec: next, problems, dropped, shrunk, droppedCriteria };
}

/** `01-spec/reduce/v<N>/reduce.json`: a reduction of plan version N asked by the Operator. */
export const PlanReduceRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  /** The approved plan version that was reduced. */
  planVersion: z.number().int().min(1),
  /** The plan version it became; absent when the reduction was refused. */
  newPlanVersion: z.number().int().min(2).optional(),
  status: z.enum(["applied", "refused"]),
  /** The Operator's words, as given. */
  text: z.string().min(1),
  by: z.string().min(1),
  builtCount: z.number().int().min(0),
  dropped: z.array(z.strictObject({ id: z.string(), title: z.string() })),
  shrunk: z.array(
    z.strictObject({
      id: z.string(),
      title: z.string(),
      removedCriteria: z.array(z.string()),
      narrowedCriteria: z.array(z.string()),
    }),
  ),
  droppedCriteria: z.array(z.string()),
  /** The supervisor's reason, or why the reduction was refused. Internal. */
  reason: z.string().optional(),
  createdAt: z.iso.datetime(),
});
export type PlanReduceRecord = z.infer<typeof PlanReduceRecordSchema>;
