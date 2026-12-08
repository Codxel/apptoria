import { type FileClaim, type TaskState, turnSettings } from "@apptoria/core";
import { type Ctx, event, moveTask, type Resolved, refOf } from "../context.js";
import { readTurnProductConfig, TURN_PREFIX, turnsOffReason } from "./enter.js";
import { finishTurnMove, promoteWaiting, type TurnCause } from "./promote.js";

/** States past which a task holds no files (design 5.3). */
const FINISHED: ReadonlySet<TaskState> = new Set(["merged", "learning", "done", "cancelled"]);

/** States of a task ahead that wait on the Operator (design 5.5 step 4 of the tick). */
const WAITS_ON_OPERATOR: ReadonlySet<TaskState> = new Set([
  "human_review",
  "plan_review",
  "awaiting_answers",
  "blocked",
]);

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * The runner's repair pass over file turns (milestone 7 design 5.5, `TurnKeeper.tick`). Cheap
 * database reads only; the direct callers (`handleMerged`, cancel) do the work, the tick only
 * repairs what a crash left half done and sends the stale notice.
 */
export class TurnKeeper {
  constructor(
    private readonly d: Resolved,
    private readonly tenantId: string,
  ) {}

  async tick(): Promise<void> {
    const claims = this.d.claims;
    if (!claims) return;
    const open = await claims.list(this.tenantId);
    // 1. Open rows of finished tasks: a crash between the merge (or cancel) and the release.
    const projects = new Set<string>();
    // The tick can run between a task's move to `merged` and `handleMerged`'s own release, so
    // the turn it gives still names the task that left.
    const causes = new Map<string, TurnCause>();
    for (const claim of open) {
      const record = await this.d.store.get(claim.tenantId, claim.taskId);
      if (!record || FINISHED.has(record.state)) {
        const reason = record?.state === "cancelled" || !record ? "cancelled" : "merged";
        if (await claims.release({ tenantId: claim.tenantId, taskId: claim.taskId }, reason)) {
          causes.set(claim.projectId, { taskId: claim.taskId, reason });
        }
      }
      if (claim.status === "waiting") projects.add(claim.projectId);
    }
    // 2. Promotion for every product with a waiting row.
    for (const projectId of projects) {
      await promoteWaiting(
        this.d,
        { tenantId: this.tenantId, projectId },
        causes.get(projectId) ?? ((claim) => this.causeOf(claim)),
      );
    }
    // 3. Tasks in awaiting_turn: a holding row finishes the move; no row, or turns off, builds.
    const waiting = await this.d.store.list(this.tenantId, { states: ["awaiting_turn"] });
    for (const record of waiting) {
      const row = await claims.get(refOf(record.task));
      if (row?.status === "holding") {
        await finishTurnMove(this.d, row, await this.causeOf(row));
        continue;
      }
      if (!row || row.status === "released" || (await this.turnsOff(record.task.projectId))) {
        await this.buildWithoutTurn(record.task.id);
      }
    }
    // 4. The stale notice.
    for (const row of await claims.list(this.tenantId, { statuses: ["waiting"] })) {
      await this.staleNotice(row);
    }
  }

  /**
   * The release that gave a holding row its turn, when the tick finishes a move the direct
   * caller left (a crash, or a busy lock): the last row of the product released after this one
   * entered the line and before its turn. None for a skipped turn.
   */
  private async causeOf(row: FileClaim): Promise<TurnCause | undefined> {
    const claims = this.d.claims;
    if (!claims || row.skippedBy || !row.turnAt) return undefined;
    const turnAt = row.turnAt;
    const released = await claims.list(this.tenantId, {
      projectId: row.projectId,
      statuses: ["released"],
    });
    const before = released
      .filter(
        (c) =>
          c.releasedAt !== undefined &&
          c.releaseReason !== undefined &&
          c.releasedAt >= row.queuedAt &&
          c.releasedAt <= turnAt,
      )
      .sort((a, b) => (a.releasedAt as string).localeCompare(b.releasedAt as string))
      .at(-1);
    return before?.releaseReason
      ? { taskId: before.taskId, reason: before.releaseReason }
      : undefined;
  }

  private async turnsOff(projectId: string): Promise<boolean> {
    const project = await this.d.projects.get({ tenantId: this.tenantId, projectId });
    if (!project) return false;
    const fake = { d: this.d } as Ctx;
    const product = await readTurnProductConfig(fake, project);
    return turnsOffReason(fake, product.config) !== undefined;
  }

  /** `awaiting_turn -> building` with no turn (turns were switched off, or the row was lost). */
  private async buildWithoutTurn(taskId: string): Promise<void> {
    const ref = { tenantId: this.tenantId, taskId };
    const lock = await this.d.runLog.acquireLock(ref);
    if (!lock) return;
    try {
      const record = await this.d.store.get(ref.tenantId, ref.taskId);
      if (record?.state !== "awaiting_turn") return;
      const ctx: Ctx = { d: this.d, task: record.task, ref: refOf(record.task) };
      await moveTask(ctx, "awaiting_turn", "building", "Turns are off; building");
    } finally {
      await lock.release();
    }
  }

  private async staleNotice(row: FileClaim): Promise<void> {
    const claims = this.d.claims;
    if (!claims) return;
    const now = this.d.now().getTime();
    const hours = this.staleHours();
    const waited = now - Date.parse(row.queuedAt);
    if (waited < hours * 60 * 60 * 1000) return;
    if (row.staleNotifiedAt !== undefined && now - Date.parse(row.staleNotifiedAt) < DAY_MS) {
      return;
    }
    const ref = { tenantId: row.tenantId, taskId: row.taskId };
    const first = (await claims.blockers(ref))[0];
    if (!first) return;
    const ahead = await this.d.store.get(row.tenantId, first.taskId);
    if (!ahead || !WAITS_ON_OPERATOR.has(ahead.state)) return;
    const id = row.taskId;
    const decide =
      ahead.state === "human_review"
        ? `${TURN_PREFIX} review ${first.taskId}`
        : `${TURN_PREFIX} status ${first.taskId}`;
    await this.d.notifier.notify({
      taskId: id,
      level: "warn",
      message: `${id} has waited ${Math.floor(waited / 3_600_000)} h behind ${first.taskId}, which waits for you (${ahead.state}). Decide: ${decide}. Or skip the turn: ${TURN_PREFIX} turn ${id} --skip`,
    });
    await claims.markStaleNotified(ref);
    const record = await this.d.store.get(row.tenantId, row.taskId);
    if (record) {
      const ctx: Ctx = { d: this.d, task: record.task, ref: refOf(record.task) };
      await event(ctx, {
        type: "notice",
        note: `Waited ${Math.floor(waited / 3_600_000)} h behind ${first.taskId} (${ahead.state}); the Operator was told`,
      }).catch(() => undefined);
    }
  }

  private staleHours(): number {
    return turnSettings(this.d.config).staleNoticeHours;
  }
}
