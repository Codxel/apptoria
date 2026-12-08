import type { PreviewRemoveReason, PreviewStatus, PreviewStore, TaskRef } from "@apptoria/core";
import { type Ctx, event } from "../context.js";
import { recordFailure } from "../learning/failures.js";

/** Statuses with no process: a row in one of them and without a worktree has nothing to clean. */
const IDLE: readonly PreviewStatus[] = ["preparing", "requested", "stopped", "failed"];

/**
 * After a merge or a cancel (milestone 6 design 6.6): every preview of the task gets desired
 * `removed`; a row with no worktree and no process becomes `removed` at once, the others are
 * removed by the runner. Returns how many rows were marked.
 */
export async function markPreviewsRemoved(
  store: PreviewStore,
  ref: TaskRef,
  reason: PreviewRemoveReason,
  now: () => Date,
): Promise<number> {
  const marked = await store.setDesiredForTask(ref, "removed", reason);
  for (const row of await store.list(ref.tenantId, { taskId: ref.taskId })) {
    if (row.worktree || !IDLE.includes(row.status)) continue;
    await store.update(
      ref,
      row.previewId,
      { status: row.status },
      { status: "removed", desired: "removed", reason, removedAt: now().toISOString() },
    );
  }
  return marked;
}

/**
 * The same for a task being driven, after the failure records of its failed previews (the
 * removal overwrites the reason that holds the failure code). A store error becomes one notice
 * and never fails the merge or the cancel.
 */
export async function markTaskPreviewsRemoved(
  ctx: Ctx,
  reason: PreviewRemoveReason,
): Promise<void> {
  const store = ctx.d.previews;
  if (!store) return;
  await recordPreviewFailures(ctx);
  try {
    await markPreviewsRemoved(store, ctx.ref, reason, ctx.d.now);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await event(ctx, { type: "notice", note: `Previews not marked removed: ${message}` });
  }
}

/**
 * One `preview_failed` failure record per failed preview that has none yet (milestone 6 design
 * 3.5), before the learning input is collected. Sets `failure_recorded` so a rerun records none.
 */
export async function recordPreviewFailures(ctx: Ctx): Promise<number> {
  const store = ctx.d.previews;
  if (!store) return 0;
  let count = 0;
  try {
    const rows = await store.list(ctx.task.tenantId, { taskId: ctx.task.id, statuses: ["failed"] });
    for (const row of rows) {
      if (row.failureRecorded) continue;
      const code = row.reason ?? "internal_error";
      const line =
        (row.detail ?? "")
          .split(/\r?\n/)
          .find((l) => l.trim() !== "")
          ?.trim() ?? "";
      await recordFailure(ctx, {
        kind: "preview_failed",
        step: "previewing",
        code,
        reason: `preview did not start: ${code}`,
        summary: `Preview ${row.previewId} did not start (${code})${line ? `: ${line}` : ""}`,
      });
      await store.update(ctx.ref, row.previewId, { status: "failed" }, { failureRecorded: true });
      count += 1;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await event(ctx, { type: "notice", note: `Preview failures not recorded: ${message}` });
  }
  return count;
}
