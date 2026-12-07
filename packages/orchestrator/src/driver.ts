import { LeakError, type TaskRecord, type TaskRef, type TaskState } from "@apptoria/core";
import { block, type Ctx, type Resolved, refOf } from "./context.js";
import { handleAnalyzing, handleQueued } from "./handlers/analyzing.js";
import { handleApproving } from "./handlers/approving.js";
import { handleAwaitingAnswers } from "./handlers/awaiting-answers.js";
import { handleBuilding } from "./handlers/building.js";
import { handlePlanReady, handlePlanReview } from "./handlers/plan.js";
import { handleReviewing } from "./handlers/reviewing.js";
import type { Handler } from "./handlers/types.js";
import { handleVerifying } from "./handlers/verifying.js";
import { leakNote } from "./publish.js";

/** States the driver acts on. Every other state parks the loop. */
export const HANDLERS: Partial<Record<TaskState, Handler>> = {
  queued: handleQueued,
  analyzing: handleAnalyzing,
  awaiting_answers: handleAwaitingAnswers,
  plan_ready: handlePlanReady,
  plan_review: handlePlanReview,
  building: handleBuilding,
  verifying: handleVerifying,
  reviewing: handleReviewing,
  approving: handleApproving,
};

/** Another process holds the task lock. */
export class TaskLockedError extends Error {
  constructor(taskId: string) {
    super(`${taskId} is already being run by another process`);
    this.name = "TaskLockedError";
  }
}

const MAX_STEPS = 1000;

async function requireRecord(d: Resolved, ref: TaskRef): Promise<TaskRecord> {
  const record = await d.store.get(ref.tenantId, ref.taskId);
  if (!record) throw new Error(`Task ${ref.taskId} not found`);
  return record;
}

/** Runs `fn` while holding the per-task lock. */
export async function withTaskLock<T>(
  d: Resolved,
  ref: TaskRef,
  fn: (ctx: Ctx, record: TaskRecord) => Promise<T>,
): Promise<T> {
  const lock = await d.runLog.acquireLock(ref);
  if (!lock) throw new TaskLockedError(ref.taskId);
  try {
    const record = await requireRecord(d, ref);
    return await fn({ d, task: record.task, ref: refOf(record.task) }, record);
  } finally {
    await lock.release();
  }
}

/**
 * The loop: read the state from the store, dispatch to its handler, repeat until a handler parks
 * (waiting on a human or blocked) or the state has no handler.
 */
export async function drive(d: Resolved, ref: TaskRef): Promise<TaskRecord> {
  return withTaskLock(d, ref, async (ctx) => {
    for (let step = 0; step < MAX_STEPS; step++) {
      const record = await requireRecord(d, ref);
      const handler = HANDLERS[record.state];
      if (!handler) return record;
      const current: Ctx = { ...ctx, task: record.task };
      let outcome: "continue" | "park";
      try {
        outcome = await handler(current);
      } catch (error) {
        if (!(error instanceof LeakError)) throw error;
        const now = await requireRecord(d, ref);
        await block(current, now.state, leakNote(error));
        return requireRecord(d, ref);
      }
      if (outcome === "park") return requireRecord(d, ref);
    }
    throw new Error(`${ref.taskId}: the driver did not settle after ${MAX_STEPS} steps`);
  });
}
