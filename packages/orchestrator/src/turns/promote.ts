import type { FileClaim, ProjectRef, TaskRef } from "@apptoria/core";
import { type Ctx, event, moveTask, type Resolved, refOf } from "../context.js";
import { TURN_PREFIX } from "./enter.js";

/**
 * Sets the claim of a task `released` (milestone 7 design 5.5). Nothing when turns are not wired,
 * there is no row, or it is released already. Returns whether a row was released.
 */
export async function releaseClaim(
  d: Pick<Resolved, "claims">,
  ref: TaskRef,
  reason: "merged" | "cancelled",
): Promise<boolean> {
  if (!d.claims) return false;
  return d.claims.release(ref, reason);
}

/** Why the turn came, for the note and the notice: `T-0041 merged`. */
export type TurnCause = { taskId: string; reason: "merged" | "cancelled" };

function causeText(cause: TurnCause | undefined): string {
  if (!cause) return "the files it waited for are free";
  return `${cause.taskId} ${cause.reason === "merged" ? "merged" : "was cancelled"}`;
}

/**
 * Promotes the waiting tasks of a product that nothing ahead blocks anymore (design 5.5): the rows
 * first, in one transaction, then each task's move out of `awaiting_turn` under its own lock,
 * taken without waiting. A busy lock or a failed move is left to the runner tick: the row already
 * says `holding`. Returns the ids of the tasks moved to `building`.
 */
export async function promoteWaiting(
  d: Resolved,
  project: ProjectRef,
  cause?: TurnCause | ((claim: FileClaim) => Promise<TurnCause | undefined>),
): Promise<string[]> {
  if (!d.claims) return [];
  const promoted = await d.claims.promote(project);
  const moved: string[] = [];
  for (const claim of promoted) {
    try {
      const why = typeof cause === "function" ? await cause(claim) : cause;
      if (await finishTurnMove(d, claim, why)) moved.push(claim.taskId);
    } catch {
      // The runner tick finishes the move (design 5.5 step 2).
    }
  }
  return moved;
}

/**
 * The move `awaiting_turn -> building` of a task whose row is `holding` (design 5.5 step 2), under
 * its lock taken without waiting. False when the lock is busy or the task does not wait.
 */
export async function finishTurnMove(
  d: Resolved,
  claim: Pick<FileClaim, "tenantId" | "taskId" | "skippedBy">,
  cause?: TurnCause,
): Promise<boolean> {
  const ref: TaskRef = { tenantId: claim.tenantId, taskId: claim.taskId };
  const lock = await d.runLog.acquireLock(ref);
  if (!lock) return false;
  try {
    const record = await d.store.get(ref.tenantId, ref.taskId);
    if (record?.state !== "awaiting_turn") return false;
    const ctx: Ctx = { d, task: record.task, ref: refOf(record.task) };
    const why = causeText(cause);
    await event(ctx, {
      type: "turn",
      note: `its turn came: ${why}`,
      data: { status: "holding", ...(cause ? { after: cause.taskId, reason: cause.reason } : {}) },
    });
    await moveTask(ctx, "awaiting_turn", "building", `Its turn came: ${why}`);
    const project = await d.projects.get({
      tenantId: ref.tenantId,
      projectId: record.task.projectId,
    });
    const tip = project
      ? await d.host.inspect(project).then(
          (i) => i.headSha,
          () => undefined,
        )
      : undefined;
    const from = tip ? ` It starts from the default branch at ${tip.slice(0, 7)}.` : "";
    const manual =
      record.dispatch === "manual" ? ` Continue: ${TURN_PREFIX} resume ${record.task.id}` : "";
    await d.notifier.notify({
      taskId: record.task.id,
      level: "info",
      message: `Its turn came: ${why}.${from}${manual}`,
    });
    return true;
  } finally {
    await lock.release();
  }
}

/** Thrown when a task's turn cannot be skipped (milestone 7 design 9.1): exit code 2. */
export class TurnRefusedError extends Error {
  constructor(
    message: string,
    readonly reason: "not_waiting" | "finished",
  ) {
    super(message);
    this.name = "TurnRefusedError";
  }
}

export type SkipTurnResult = {
  taskId: string;
  skippedBy: string;
  behind: string[];
  paths: string[];
};

/**
 * The Operator skips a task's turn (design 5.7), under the task lock: the row becomes `holding`
 * with who skipped and keeps its entries, and the task moves `awaiting_turn -> building`. The
 * caller hands the run to the runner or runs it in the foreground.
 */
export async function skipTurnNow(ctx: Ctx, by: string): Promise<SkipTurnResult> {
  const record = await ctx.d.store.get(ctx.task.tenantId, ctx.task.id);
  const state = record?.state ?? "queued";
  if (state === "done" || state === "cancelled") {
    throw new TurnRefusedError(`${ctx.task.id} is ${state}.`, "finished");
  }
  if (state !== "awaiting_turn") {
    throw new TurnRefusedError(
      `${ctx.task.id} does not wait for a turn (state ${state}).`,
      "not_waiting",
    );
  }
  const claims = ctx.d.claims;
  const blockers = claims ? await claims.blockers(ctx.ref) : [];
  if (claims) await claims.skip(ctx.ref, by);
  const behind = blockers.map((b) => b.taskId);
  const first = blockers[0];
  const where = first ? `${first.taskId} (${first.paths.join(", ")})` : "no task";
  await event(ctx, {
    type: "turn",
    note: `turn skipped by ${by}`,
    data: {
      status: "skipped",
      skippedBy: by,
      behind,
      paths: [...new Set(blockers.flatMap((b) => b.paths))],
    },
  });
  await moveTask(ctx, "awaiting_turn", "building", `Turn skipped by ${by}; was behind ${where}`);
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `Turn skipped by ${by}; it was behind ${where}.`,
  });
  return {
    taskId: ctx.task.id,
    skippedBy: by,
    behind,
    paths: first ? [...first.paths] : [],
  };
}

/**
 * Release and promotion after a task leaves for good (design 5.5 callers): `merged` from
 * `handleMerged`, `cancelled` from the cancel paths. A failure is one notice event and never keeps
 * the caller from its own step. Returns the ids of the tasks that started.
 */
export async function releaseAndPromote(
  ctx: Ctx,
  reason: "merged" | "cancelled",
): Promise<string[]> {
  if (!ctx.d.claims) return [];
  try {
    await releaseClaim(ctx.d, ctx.ref, reason);
    return await promoteWaiting(
      ctx.d,
      { tenantId: ctx.task.tenantId, projectId: ctx.task.projectId },
      { taskId: ctx.task.id, reason },
    );
  } catch (error) {
    await event(ctx, {
      type: "notice",
      note: `File turns not updated: ${(error as Error).message}; the runner repairs it`,
    }).catch(() => undefined);
    return [];
  }
}
