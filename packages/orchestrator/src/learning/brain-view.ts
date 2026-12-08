import {
  type BrainRoots,
  type BrainSnapshot,
  learningSettings,
  type Machine,
  rankDecisions,
  type Spec,
  SpecSchema,
  selectGuidance,
  type Task,
  type Workspace,
} from "@apptoria/core";
import { brainRoots, type Ctx } from "../context.js";
import { paths } from "../handlers/paths.js";

/** Days a failure record counts as recent for the guidance order (design 8.2). */
export const GUIDANCE_RECENT_DAYS = 30;

/** The words a brain view ranks by: the task, and the spec goal and affected files when known. */
export function brainViewText(
  task: Pick<Task, "title" | "description">,
  spec?: Pick<Spec, "goal" | "affectedFiles">,
): string {
  return [task.title, task.description, spec?.goal ?? "", ...(spec?.affectedFiles ?? [])]
    .filter((t) => t.trim() !== "")
    .join("\n");
}

/** Failure signatures of the product with a record in the last 30 days. Never throws. */
async function recentTriggers(ctx: Ctx): Promise<string[]> {
  const store = ctx.d.failures;
  if (!store) return [];
  try {
    const since = new Date(ctx.d.now().getTime() - GUIDANCE_RECENT_DAYS * 86_400_000).toISOString();
    const records = await store.list(ctx.task.tenantId, { projectId: ctx.task.projectId, since });
    return [...new Set(records.map((r) => r.signature))];
  } catch {
    return [];
  }
}

/**
 * Trims a full snapshot for one machine (design 8.1, pure): current decisions ranked and cut at
 * `decisionIndexLines`, other paths cut at `otherPathLines`, and the guidance lines of
 * `selectGuidance` for the machine. Lessons stay in the snapshot so the brain block can count
 * them; it prints no line per lesson.
 */
export function trimSnapshot(
  full: BrainSnapshot,
  input: {
    machine: Machine;
    text: string;
    settings: Pick<
      ReturnType<typeof learningSettings>,
      "decisionIndexLines" | "otherPathLines" | "guidanceLines" | "guidanceChars"
    >;
    recentTriggers?: readonly string[];
  },
): BrainSnapshot {
  const ranked = rankDecisions(full.decisions, {
    text: input.text,
    limit: input.settings.decisionIndexLines,
  });
  const others = full.others.slice(0, Math.max(0, input.settings.otherPathLines));
  const guidance = selectGuidance(full.lessons, {
    machine: input.machine,
    text: input.text,
    limit: input.settings.guidanceLines,
    maxChars: input.settings.guidanceChars,
    ...(input.recentTriggers ? { recentTriggers: input.recentTriggers } : {}),
  });
  return {
    ...full,
    decisions: ranked.decisions,
    others,
    guidance,
    omitted: { decisions: ranked.omitted, others: full.others.length - others.length },
  };
}

/**
 * The snapshot each machine gets (design 8.1): the brain at `roots`, trimmed for the machine and
 * the task text, so the brain block of every prompt is bounded by constants instead of by the
 * age of the product.
 */
export async function brainView(
  ctx: Ctx,
  roots: BrainRoots,
  input: { machine: Machine; text: string },
): Promise<BrainSnapshot> {
  const full = await ctx.d.brain.snapshot(roots);
  return trimSnapshot(full, {
    ...input,
    settings: learningSettings(ctx.d.config),
    recentTriggers: await recentTriggers(ctx),
  });
}

/**
 * `brainView` of a task workspace for one machine, ranked by the task and, once there is one,
 * the spec goal and affected files.
 */
export async function taskBrainView(
  ctx: Ctx,
  ws: Workspace,
  machine: Machine,
): Promise<BrainSnapshot> {
  const spec = SpecSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, paths.spec));
  return brainView(ctx, brainRoots(ctx, ws), {
    machine,
    text: brainViewText(ctx.task, spec.success ? spec.data : undefined),
  });
}
