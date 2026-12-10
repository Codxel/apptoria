import { MergeDecisionSchema, mergedTaskIds, type Project } from "@apptoria/core";
import type { Ctx } from "./context.js";
import { paths } from "./handlers/paths.js";

/** States in which a task has, or is about to have, a merge recorded in its decision. */
const MERGE_STATES = [
  "automerge",
  "human_review",
  "merged",
  "learning",
  "done",
  "blocked",
] as const;

/**
 * The tasks whose merges are among `commits`, in commit order, once each, with the task title as
 * subject. Since milestone 8 (item 24) a merge message holds no task id, so the merge commit is
 * matched with the `mergeSha` each task's decision record keeps; merge subjects written before
 * (`Merge T-0041: ...`) still count.
 */
export async function mergedTasksIn(
  ctx: Pick<Ctx, "d" | "task">,
  project: Pick<Project, "tenantId" | "projectId">,
  commits: readonly { sha: string; subject?: string }[],
): Promise<{ taskId: string; subject?: string }[]> {
  if (commits.length === 0) return [];
  const bySha = new Map<string, { taskId: string; subject: string }>();
  try {
    const tasks = await ctx.d.store.list(project.tenantId, {
      projectId: project.projectId,
      states: [...MERGE_STATES],
    });
    for (const { task } of tasks) {
      if (task.id === ctx.task.id) continue;
      const parsed = MergeDecisionSchema.safeParse(
        await ctx.d.runLog.readJson({ tenantId: task.tenantId, taskId: task.id }, paths.decision),
      );
      const sha = parsed.success ? parsed.data.merge?.mergeSha : undefined;
      if (sha !== undefined) bySha.set(sha, { taskId: task.id, subject: task.title });
    }
  } catch {
    // The names are for notes only: without the store, only old merge subjects name tasks.
  }
  const out: { taskId: string; subject?: string }[] = [];
  const seen = new Set<string>();
  for (const commit of commits) {
    const known = bySha.get(commit.sha);
    if (known !== undefined) {
      if (!seen.has(known.taskId)) out.push(known);
      seen.add(known.taskId);
      continue;
    }
    const legacy = mergedTaskIds([commit.subject ?? ""])[0];
    if (legacy === undefined || seen.has(legacy)) continue;
    seen.add(legacy);
    const subject = (commit.subject ?? "").slice(`Merge ${legacy}:`.length).trim();
    out.push({ taskId: legacy, ...(subject ? { subject } : {}) });
  }
  return out;
}
