import { CiReportSchema } from "@apptoria/core";
import { type Ctx, event, moveTask } from "../context.js";
import { advance, duePreview, reviewingNote } from "../preview/advance.js";
import { pendingRequest, publishPreview } from "../preview/publish.js";
import { requireRunState } from "../run-state.js";
import { readSpec } from "./load.js";
import { paths } from "./paths.js";
import type { Outcome } from "./types.js";
import { currentUnit } from "./unit.js";

/**
 * previewing (milestone 6 design 5.2), re-entrant: records the preview of the verified unit and
 * writes its note, then moves on at once. Never waits for a server and never blocks: an error
 * becomes one notice and the task goes on.
 */
export async function handlePreviewing(ctx: Ctx): Promise<Outcome> {
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const spec = await readSpec(ctx);
  const unit = currentUnit(spec, state);
  if (unit.kind === "increment" && state.reviewRound !== undefined) {
    // A crash after `advance` wrote the run state of a review round and before the move.
    await moveTask(ctx, "previewing", "reviewing", reviewingNote(state.workspace?.branch ?? ""));
    return "continue";
  }
  const report = CiReportSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, `${paths.verify(unit.id, state.attempt)}/ci-report.json`),
  );
  if (!report.success || !report.data.passed) {
    await moveTask(
      ctx,
      "previewing",
      "building",
      `no verified report for ${unit.id}; building again`,
    );
    return "continue";
  }

  try {
    // Only a due unit reaches this state; `assume_due` keeps the every_n_tasks count of the move.
    const due = await duePreview(ctx, { state, spec, unit, counted: "assume_due" });
    if (due.due && due.trigger) {
      const request = due.trigger === "on_demand" ? await pendingRequest(ctx) : undefined;
      await publishPreview(ctx, {
        unit,
        sha: report.data.headSha,
        trigger: due.trigger,
        requestedBy: request?.requestedBy ?? "factory",
      });
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await event(ctx, {
      type: "notice",
      step: "previewing",
      note: `Preview not recorded: ${message}`,
    });
    await ctx.d.notifier.notify({
      taskId: ctx.task.id,
      level: "warn",
      message: `Preview of ${ctx.task.id} was not recorded: ${message}. The task continues.`,
    });
  }

  return advance(ctx, "previewing", {
    state: await requireRunState(ctx.d.runLog, ctx.ref),
    spec,
    unit,
  });
}
