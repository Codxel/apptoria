import { type Ctx, event, moveTask } from "../context.js";
import type { Outcome } from "./types.js";

/** The notice of the pass-through `learning` state until the brain writer exists. */
export const LEARNING_NOTE = "Brain writer arrives in milestone 5; nothing recorded";

/**
 * merged (milestone 3 design section 7, step 6): the merge itself happened under
 * `factory approve`. Pass-through to `learning`.
 */
export async function handleMerged(ctx: Ctx): Promise<Outcome> {
  await moveTask(ctx, "merged", "learning", "Nothing to record yet");
  return "continue";
}

/** learning: pass-through to `done` until the brain writer arrives in milestone 5. */
export async function handleLearning(ctx: Ctx): Promise<Outcome> {
  await event(ctx, { type: "notice", step: "learning", note: LEARNING_NOTE });
  await moveTask(ctx, "learning", "done", "Merged; nothing recorded (milestone 5)");
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `${ctx.task.id} is done: merged`,
  });
  return "park";
}
