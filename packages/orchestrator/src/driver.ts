import { LeakError, type TaskRecord, type TaskRef, type TaskState } from "@apptoria/core";
import { block, type Ctx, type Resolved, refOf } from "./context.js";
import { handleAnalyzing, handleQueued } from "./handlers/analyzing.js";
import { handleApproving } from "./handlers/approving.js";
import { handleAutomerge } from "./handlers/automerge.js";
import { handleAwaitingAnswers } from "./handlers/awaiting-answers.js";
import { handleBuilding } from "./handlers/building.js";
import { handleLearning, handleMerged } from "./handlers/closing.js";
import { handlePlanReady, handlePlanReview } from "./handlers/plan.js";
import { handlePreviewing } from "./handlers/previewing.js";
import { handleReviewing } from "./handlers/reviewing.js";
import { handleRisk } from "./handlers/risk.js";
import type { Handler } from "./handlers/types.js";
import { handleVerifying } from "./handlers/verifying.js";
import { recordFailure } from "./learning/failures.js";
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
  // Milestone 6 design 5.2: takes a worker slot only for the seconds the note takes.
  previewing: handlePreviewing,
  reviewing: handleReviewing,
  approving: handleApproving,
  risk: handleRisk,
  automerge: handleAutomerge,
  merged: handleMerged,
  learning: handleLearning,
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

export type DriveOptions = {
  /**
   * Called with the fresh record before each handler dispatch; false returns the record at once.
   * Uses (design 5.2): yield at a step boundary, stop after a lost lease, and handle only a human
   * wait before handing the run off.
   */
  shouldContinue?: (record: TaskRecord) => boolean | Promise<boolean>;
};

/**
 * The loop: read the state from the store, dispatch to its handler, repeat until a handler parks
 * (waiting on a human or blocked), the state has no handler, or `shouldContinue` says stop.
 */
export async function drive(
  d: Resolved,
  ref: TaskRef,
  options: DriveOptions = {},
): Promise<TaskRecord> {
  return withTaskLock(d, ref, async (ctx) => {
    for (let step = 0; step < MAX_STEPS; step++) {
      const record = await requireRecord(d, ref);
      const handler = HANDLERS[record.state];
      if (!handler) return record;
      if (options.shouldContinue && !(await options.shouldContinue(record))) return record;
      const current: Ctx = { ...ctx, task: record.task };
      let outcome: "continue" | "park";
      try {
        outcome = await handler(current);
      } catch (error) {
        if (!(error instanceof LeakError)) throw error;
        const now = await requireRecord(d, ref);
        const rules = [...new Set(error.leaks.map((l) => l.rule))].join(", ");
        // The leak rules only, never the matched text (milestone 5 design 5.1).
        await recordFailure(current, {
          kind: "leak_blocked",
          step: now.state,
          reason: `leak rules: ${rules}`,
          summary: `The leak filter blocked client content while ${now.state}: ${rules}`,
        });
        await block(current, now.state, leakNote(error));
        return requireRecord(d, ref);
      }
      if (outcome === "park") return requireRecord(d, ref);
    }
    throw new Error(`${ref.taskId}: the driver did not settle after ${MAX_STEPS} steps`);
  });
}
