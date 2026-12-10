import type { TaskState } from "@apptoria/core";
import { type Ctx, event, moveTask } from "../context.js";
import { markTaskPreviewsRemoved } from "../preview/cleanup.js";
import { requireRunState } from "../run-state.js";
import { releaseAndPromote } from "../turns/promote.js";
import type { Outcome } from "./types.js";

/** The prefix of the note of a task closed with nothing to change (repeat trial of milestone 8). */
export const NOTHING_TO_CHANGE_PREFIX = "Nothing to change";

/** Where the factory learned that the task has nothing to build. */
export type NothingSource = "analysis" | "answer" | "builder";

/** The task note of a task closed with nothing to change. */
export function nothingToChangeNote(reason: string): string {
  const text = reason.trim().replace(/\s+/g, " ");
  return `${NOTHING_TO_CHANGE_PREFIX}: ${text.length > 500 ? `${text.slice(0, 497)}...` : text}`;
}

/**
 * Closes a task that has nothing to build (repeat trial of milestone 8, task T-0017): the
 * Supervisor said the request is already satisfied, the answers chose an option that means
 * nothing is to be built, or the builder finished with no file changed on the task branch. The
 * task moves to `done` with the note "Nothing to change: <reason>", with no build, review, risk
 * gate, or merge after it. Its files are freed and its worktree is removed (the branch too when
 * it has no commit). Returns `park`: the task is finished.
 */
export async function closeNothingToChange(
  ctx: Ctx,
  from: Extract<TaskState, "analyzing" | "verifying">,
  input: { reason: string; source: NothingSource },
): Promise<Outcome> {
  const note = nothingToChangeNote(input.reason);
  await event(ctx, {
    type: "notice",
    note,
    data: { nothingToChange: true, source: input.source },
  });
  await moveTask(ctx, from, "done", note);
  await markTaskPreviewsRemoved(ctx, "cancelled");
  await releaseAndPromote(ctx, "cancelled");
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  if (state.workspace) {
    const project = await ctx.d.projects.get({
      tenantId: ctx.task.tenantId,
      projectId: ctx.task.projectId,
    });
    if (project) {
      await ctx.d.host
        .removeWorkspace(project, state.workspace, { deleteBranchIfEmpty: true })
        .catch(async (error: unknown) => {
          await event(ctx, {
            type: "notice",
            note: `The worktree was not removed: ${(error as Error).message}`,
          });
        });
    }
  }
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `Done with nothing to change: ${input.reason}`,
  });
  return "park";
}
