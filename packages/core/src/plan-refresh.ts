import { z } from "zod";
import type { Capture } from "./captures.js";
import { type Spec, specScopeChanged } from "./spec.js";

/**
 * Refresh of the plan when the default branch moved before the build (milestone 8 item 12): one
 * bounded call of the supervisor that may edit `affectedFiles`, `captures`, increment
 * descriptions, and criterion routes, and nothing else. Everything here is pure.
 */

/** What the supervisor returns in refresh mode (wire schema): the editable parts of the plan. */
export const SupervisorRefreshOutputSchema = z.strictObject({
  /** The whole new list, as in the plan. */
  affectedFiles: z.array(z.string()),
  /** The whole new list, as in the plan. */
  captures: z.array(
    z.strictObject({
      route: z.string().min(1),
      viewport: z.enum(["desktop", "mobile", "both"]),
      note: z.string().optional(),
    }),
  ),
  /** New descriptions of increments, by id. Increments not listed keep theirs. */
  increments: z.array(z.strictObject({ id: z.string(), description: z.string().min(1) })),
  /** New routes of criteria, by id. Criteria not listed keep theirs. */
  criterionRoutes: z.array(z.strictObject({ id: z.string(), route: z.string().min(1) })),
  /** Internal: what changed in the plan and why, in one or two sentences. */
  reason: z.string().min(1),
});
export type SupervisorRefreshOutput = z.infer<typeof SupervisorRefreshOutputSchema>;

/** The parts of the plan a refresh changed, for the record. */
export type RefreshEdits = {
  affectedFiles: boolean;
  captures: boolean;
  /** Increment ids with a new description. */
  increments: string[];
  /** Criterion ids with a new route. */
  routes: string[];
};

const sameList = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

const captureKey = (c: Pick<Capture, "route" | "viewport" | "note">) =>
  `${c.route}\u0000${c.viewport}\u0000${c.note ?? ""}`;

/**
 * The spec with a refresh applied, the problems that make it unusable (unknown or repeated ids),
 * and what changed. Scope, criteria texts, the increment list, and everything else are copied
 * from `spec`.
 */
export function applyRefresh(
  spec: Spec,
  output: SupervisorRefreshOutput,
): { spec: Spec; problems: string[]; edits: RefreshEdits } {
  const problems: string[] = [];
  const incrementIds = new Set(spec.increments.map((i) => i.id));
  const criterionIds = new Set(spec.acceptanceCriteria.map((c) => c.id));
  const descriptions = new Map<string, string>();
  for (const inc of output.increments) {
    if (!incrementIds.has(inc.id)) {
      problems.push(`increment ${inc.id} is not in the plan; a refresh cannot add increments`);
    } else if (descriptions.has(inc.id)) {
      problems.push(`increment ${inc.id} is listed more than once`);
    }
    descriptions.set(inc.id, inc.description);
  }
  const routes = new Map<string, string>();
  for (const r of output.criterionRoutes) {
    if (!criterionIds.has(r.id)) {
      problems.push(`criterion ${r.id} is not in the plan; a refresh cannot add criteria`);
    } else if (routes.has(r.id)) {
      problems.push(`criterion ${r.id} is listed more than once`);
    }
    routes.set(r.id, r.route);
  }
  const next: Spec = {
    ...spec,
    affectedFiles: [...output.affectedFiles],
    captures: output.captures.map((c) => ({
      route: c.route,
      viewport: c.viewport,
      ...(c.note !== undefined ? { note: c.note } : {}),
    })),
    increments: spec.increments.map((inc) => {
      const description = descriptions.get(inc.id);
      return description !== undefined ? { ...inc, description } : inc;
    }),
    acceptanceCriteria: spec.acceptanceCriteria.map((c) => {
      const route = routes.get(c.id);
      return route !== undefined ? { ...c, route } : c;
    }),
  };
  const edits: RefreshEdits = {
    affectedFiles: !sameList(spec.affectedFiles, next.affectedFiles),
    captures: !sameList(spec.captures.map(captureKey), next.captures.map(captureKey)),
    increments: next.increments
      .filter((inc, i) => inc.description !== spec.increments[i]?.description)
      .map((inc) => inc.id),
    routes: next.acceptanceCriteria
      .filter((c, i) => c.route !== spec.acceptanceCriteria[i]?.route)
      .map((c) => c.id),
  };
  if (specScopeChanged(spec, next, 0)) {
    problems.push("the refresh changed the scope of the plan");
  }
  return { spec: next, problems, edits };
}

/** True when a refresh changed nothing of the plan. */
export function refreshChangedNothing(edits: RefreshEdits): boolean {
  return (
    !edits.affectedFiles &&
    !edits.captures &&
    edits.increments.length === 0 &&
    edits.routes.length === 0
  );
}

export const REFRESH_STATUSES = [
  /** The refreshed plan replaced the plan. */
  "applied",
  /** The supervisor kept the plan as it was. */
  "unchanged",
  /** The refresh changed the scope; the old plan is used. */
  "discarded",
  /** The supervisor did not give a usable answer; the old plan is used. */
  "failed",
  /** No budget was left for the call; the old plan is used. */
  "skipped_budget",
] as const;

/** Most changed default branch files a refresh record and prompt list. */
export const MAX_REFRESH_CHANGED_FILES = 200;

/** `01-spec/refresh/v<N>/refresh.json`: one refresh of plan version N at one build start. */
export const PlanRefreshRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  planVersion: z.number().int().min(1),
  planBaseSha: z.string(),
  startBaseSha: z.string(),
  status: z.enum(REFRESH_STATUSES),
  /** Files changed on the default branch since the plan, as given to the supervisor. */
  changedOnBase: z.array(z.string()).max(MAX_REFRESH_CHANGED_FILES),
  /** How many there were before the list was cut. */
  changedOnBaseCount: z.number().int().min(0),
  /** Plan paths among them, the reason the refresh ran. */
  changedInPlan: z.array(z.string()),
  edits: z
    .strictObject({
      affectedFiles: z.boolean(),
      captures: z.boolean(),
      increments: z.array(z.string()),
      routes: z.array(z.string()),
    })
    .optional(),
  /** The supervisor's reason, or why the old plan is used. Internal. */
  reason: z.string().optional(),
  /** Whether the project map was part of the input (milestone 8 item 19). */
  projectMap: z.boolean(),
  createdAt: z.iso.datetime(),
});
export type PlanRefreshRecord = z.infer<typeof PlanRefreshRecordSchema>;

/**
 * Whether a build start needs a refresh (milestone 8 item 12): the task branch was moved to a
 * newer default branch, the plan still holds, and at least one file changed on the default
 * branch is under a path the plan names.
 */
export function refreshNeeded(turn: {
  refreshed: boolean;
  planBaseSha: string;
  startBaseSha: string;
  changed: readonly unknown[];
  invalid: readonly unknown[];
}): boolean {
  return (
    turn.refreshed &&
    turn.planBaseSha !== turn.startBaseSha &&
    turn.changed.length > 0 &&
    turn.invalid.length === 0
  );
}
