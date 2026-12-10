import {
  type Answer,
  checkEngineAssignments,
  EngineConfigError,
  type EntryStatus,
  type IntakeChannel,
  type IntakeItem,
  type Learning,
  type TaskRecord,
  TERMINAL_STATES,
} from "@apptoria/core";
import { writeCost } from "./budget.js";
import { block, event, moveTask, type OrchestratorDeps, refOf, resolveDeps } from "./context.js";
import { type DriveOptions, drive, withTaskLock } from "./driver.js";
import { type AcceptInput, type AcceptResult, acceptNow } from "./handlers/accept.js";
import { submitAnswersNow } from "./handlers/awaiting-answers.js";
import { LearnRefusedError, runLearning } from "./handlers/closing.js";
import { nextCycleAttempt } from "./handlers/cursor.js";
import {
  type ApproveResult,
  approveNow,
  type OperatorDecisionInput,
  rejectNow,
} from "./handlers/decision.js";
import { type CreateTaskInput, createTaskImpl } from "./handlers/intake.js";
import { readApproval } from "./handlers/load.js";
import {
  applyBrainChange,
  type BrainApplyResult,
  type BrainRevertResult,
  readProposal,
  rejectBrainEntries,
  revertBrainChange,
} from "./handlers/merge.js";
import { decidePlanNow, type PlanDecision } from "./handlers/plan.js";
import {
  type ReduceScopeInput,
  type ReduceScopeResult,
  reduceScopeNow,
} from "./handlers/reduce.js";
import { readVerdict } from "./handlers/reviewing.js";
import { recordFailure } from "./learning/failures.js";
import { type IntakeResult, intakeItem, type PollSummary, pollIntake } from "./learning/intake.js";
import { learningSwitches } from "./learning/switches.js";
import { recordInstruction } from "./operator.js";
import { markTaskPreviewsRemoved } from "./preview/cleanup.js";
import { type AddFeedbackInput, type AddFeedbackResult, addFeedback } from "./preview/feedback.js";
import { type PreviewRequestResult, requestPreviewImpl } from "./preview/request.js";
import { requireRunState, without, writeRunState } from "./run-state.js";
import {
  finishTurnMove,
  releaseAndPromote,
  type SkipTurnResult,
  skipTurnNow,
} from "./turns/promote.js";
import { TurnKeeper } from "./turns/tick.js";

/** `crashLimit`: the runner's crash limit; a `crash_limit` failure record is written (milestone 5 design 5.1). */
export type BlockByFactoryOptions = { crashLimit?: { abandons: number } };

export type Orchestrator = {
  createTask(input: CreateTaskInput): Promise<TaskRecord>;
  /**
   * Drives the task until it parks (waiting on a human), is blocked, reaches a state with no
   * handler, or `options.shouldContinue` returns false before a step.
   */
  run(tenantId: string, taskId: string, options?: DriveOptions): Promise<TaskRecord>;
  /** `awaiting_answers -> analyzing`. Does not continue the run; call `run` for that. */
  submitAnswers(
    tenantId: string,
    taskId: string,
    answers: Answer[],
    unanswered: string[],
  ): Promise<void>;
  decidePlan(tenantId: string, taskId: string, decision: PlanDecision): Promise<void>;
  /**
   * `blocked -> building` (approved plan, blocked while building, or a fix round after the review
   * round limit), `blocked -> reviewing` (other blocks while reviewing or approving),
   * `blocked -> risk` (blocked from risk or automerge), or `blocked -> analyzing`.
   */
  unblock(tenantId: string, taskId: string, instructions?: string): Promise<void>;
  /**
   * Cancels the task under its lock. Its claim is released and tasks behind it are promoted
   * (milestone 7 design 5.5); `started` lists the tasks whose turn came.
   */
  cancel(tenantId: string, taskId: string, by: string): Promise<CancelResult>;
  /**
   * The Operator skips a waiting task's turn (milestone 7 design 5.7), called only by
   * `apptoria turn T-NNNN --skip`. Throws `TurnRefusedError` when the task does not wait. Does
   * not continue the run; hand it to the runner or call `run`.
   */
  skipTurn(tenantId: string, taskId: string, by: string): Promise<SkipTurnResult>;
  /** One repair pass over file turns (milestone 7 design 5.5), for the runner tick. */
  tickTurns(tenantId: string): Promise<void>;
  /**
   * Finishes the move `awaiting_turn -> building` of a task whose claim already holds its files
   * (milestone 7 design 11: a crash before the move), for `apptoria resume`. False when the claim
   * does not hold, the task does not wait, or its lock is busy.
   */
  finishTurn(tenantId: string, taskId: string): Promise<boolean>;
  /**
   * Blocks the task from its current state with a note, for the runner (a run that crashed too
   * often) and housekeeping. Under the task lock; a task already blocked or finished is left as
   * it is. Returns the record afterwards.
   */
  blockByFactory(
    tenantId: string,
    taskId: string,
    note: string,
    options?: BlockByFactoryOptions,
  ): Promise<TaskRecord>;
  /**
   * Raises the task budget by `usd` (`resume --add-budget`, design section 8): the store,
   * `task.json`, `cost.json`, and a notice event naming who raised it. Under the task lock; a
   * finished task is refused. Does not unblock; call `unblock` for that.
   */
  addBudget(tenantId: string, taskId: string, usd: number, by: string): Promise<TaskRecord>;
  /**
   * `resume --reduce-scope` (decision 0030): one bounded supervisor call makes the approved plan
   * of a blocked task smaller, checked in code (built increments frozen, nothing added), saved as
   * the next plan version with the Operator's words and approved by that request. Under the task
   * lock. Throws `ReduceScopeRefusedError` with the task left as it was. Does not unblock; call
   * `unblock` for that.
   */
  reduceScope(
    tenantId: string,
    taskId: string,
    input: ReduceScopeInput,
  ): Promise<ReduceScopeResult>;
  /**
   * The Operator approves the reviewed change at `human_review` or `risk` (milestone 4 design
   * 7.3, 7.4): merge into the product's local default branch through the risk gate's single merge
   * path and move to `merged`. Never pushes. A refusal changes only the
   * note. Under the task lock; throws when the task is not at `risk` or `human_review`. Call
   * `run` afterwards to reach `done`.
   */
  approveChange(
    tenantId: string,
    taskId: string,
    input: OperatorDecisionInput,
  ): Promise<ApproveResult>;
  /**
   * The Operator sends the reviewed change back to the builder with comments (design section 7):
   * `human_review -> building` (from `risk` through `human_review`) with an Operator verdict. Under the task lock. Call `run`
   * afterwards to continue.
   */
  rejectChange(tenantId: string, taskId: string, input: OperatorDecisionInput): Promise<TaskRecord>;
  /**
   * The Operator accepts review findings with a reason (milestone 8 design item 4), at `blocked`
   * or `human_review`. When every change of the current verdict is accepted, a blocked task moves
   * to `reviewing` and the round's reviews and verdict are reused. Under the task lock. Throws
   * `AcceptRefusedError` with nothing written. Call `run` afterwards when it moved.
   */
  acceptFindings(tenantId: string, taskId: string, input: AcceptInput): Promise<AcceptResult>;
  /**
   * The Operator applies waiting brain entries of a finished task (milestone 5 design 7.2, 7.4):
   * one commit on `factory/brain/T-NNNN`, the brain gate, and a merge commit. Never pushes. Under
   * the task lock. A refusal changes nothing but the entries' notes.
   */
  applyBrain(tenantId: string, taskId: string, input: BrainApplyInput): Promise<BrainApplyResult>;
  /** The Operator rejects waiting brain entries (design 7.5). No git. Returns the ids rejected. */
  rejectBrain(
    tenantId: string,
    taskId: string,
    input: { decidedBy: string; entryIds?: string[]; comments: string },
  ): Promise<string[]>;
  /**
   * The Operator reverses applied brain entries (design 7.5): one commit that retires, withdraws,
   * restores a status line, or removes an appended line, through the brain gate and a merge
   * commit; a factory-scope lesson leaves the learned folder. Never deletes a file and never
   * pushes. Entries whose file changed since stay applied and come back in `refused` with the
   * git commands to do it by hand. Under the task lock.
   */
  revertBrain(
    tenantId: string,
    taskId: string,
    input: { decidedBy: string; entryIds?: string[]; comments?: string },
  ): Promise<BrainRevertResult>;
  /**
   * Runs the learning step again for a `done` task whose step failed or was skipped (design 6.5),
   * in the foreground, with no transition. `addBudgetUsd` raises the task budget first. Throws
   * `LearnRefusedError` when no budget is left or the daily cap is reached.
   */
  learn(tenantId: string, taskId: string, input: LearnInput): Promise<Learning>;
  /**
   * One external request (milestone 5 design 10): the task already made for it, or a new task
   * with the item's source and external id, handed to the runner. Throws `IntakeRefusedError`
   * for an invalid item or an unknown product. Not under a task lock (there is no task yet).
   */
  intake(item: IntakeItem, channel?: IntakeChannel): Promise<IntakeResult>;
  /** Polls every configured channel once (design 10). Nothing to do without channels. */
  pollIntake(): Promise<PollSummary>;
  /** The configured intake channels (empty in phase 1). */
  readonly intakeChannels: readonly IntakeChannel[];
  /**
   * `apptoria preview T-NNNN --now` (milestone 6 design 11.1), in every mode: records the request
   * and, when no worker holds the task and a unit was verified, records the preview at once for
   * the newest verified commit. Otherwise the preview is made at the next verified unit.
   */
  requestPreview(tenantId: string, taskId: string, by: string): Promise<PreviewRequestResult>;
  /**
   * `apptoria preview T-NNNN --feedback` (milestone 6 design 9.1): records one feedback entry on
   * a preview of the task, without the task lock. It goes into the analysis when the next
   * increment is verified. Throws for an empty text or one over 4,000 characters.
   */
  addPreviewFeedback(
    tenantId: string,
    taskId: string,
    input: AddFeedbackInput,
  ): Promise<AddFeedbackResult>;
};

/** What `cancel` did besides the move (milestone 7 design 9.2). */
export type CancelResult = { started: string[] };

/** `apptoria brain approve|apply` (milestone 5 design 7.2 and section 11). */
export type BrainApplyInput = {
  decidedBy: string;
  /** Default: every waiting entry. */
  entryIds?: string[];
  comments?: string;
  /** `pending_apply`: only the entries that could have applied on their own (`brain apply`). */
  only?: "pending_apply";
};

/** `apptoria brain learn` (milestone 5 design 6.5). */
export type LearnInput = { by: string; addBudgetUsd?: number };

/** Builds the transport-agnostic orchestrator (design 5.1) over ports. */
export function createOrchestrator(deps: OrchestratorDeps): Orchestrator {
  // Refuse a machine on an engine that cannot run it, before any task moves (decision 0016).
  const problems = checkEngineAssignments(deps.config, deps.agents);
  if (problems.length > 0) throw new EngineConfigError(problems);
  const d = resolveDeps(deps);
  const ref = (tenantId: string, taskId: string) => refOf({ tenantId, id: taskId });

  return {
    createTask: (input) => createTaskImpl(d, input),

    run: (tenantId, taskId, options) => drive(d, ref(tenantId, taskId), options),

    submitAnswers: (tenantId, taskId, answers, unanswered) =>
      withTaskLock(d, ref(tenantId, taskId), (ctx) => submitAnswersNow(ctx, answers, unanswered)),

    decidePlan: (tenantId, taskId, decision) =>
      withTaskLock(d, ref(tenantId, taskId), (ctx) => decidePlanNow(ctx, decision)),

    unblock: (tenantId, taskId, instructions) =>
      withTaskLock(d, ref(tenantId, taskId), async (ctx, record) => {
        if (record.state !== "blocked") {
          throw new Error(`${taskId} is not blocked (state ${record.state})`);
        }
        const text = instructions?.trim() || undefined;
        const state = await requireRunState(d.runLog, ctx.ref);
        if (text !== undefined) {
          // Milestone 8 design item 3: reviewers and the approver see every instruction.
          await recordInstruction(ctx, {
            text,
            by: d.env.operator,
            ...(state.blockedFrom !== undefined ? { from: state.blockedFrom } : {}),
          });
        }
        const approval = await readApproval(ctx);
        const approved =
          state.planVersion > 0 &&
          approval?.planVersion === state.planVersion &&
          (approval.decision === "approved" || approval.decision === "auto");
        const fromBuild = state.blockedFrom === "building" || state.blockedFrom === "verifying";
        const base = without(state, "blockedFrom");
        if (state.blockedFrom === "previewing") {
          // Milestone 6 design 4.3: the verified report is reused and the preview is not made twice.
          await writeRunState(d.runLog, ctx.ref, {
            ...base,
            ...(text !== undefined ? { operatorInstructions: text } : {}),
          });
          await moveTask(ctx, "blocked", "verifying", "unblocked by the Operator");
          return;
        }
        if (approved && fromBuild) {
          await writeRunState(d.runLog, ctx.ref, {
            ...base,
            ...(text !== undefined ? { operatorInstructions: text } : {}),
            attempt: nextCycleAttempt(state.attempt, d.config.limits.maxCiAttempts),
          });
          await moveTask(ctx, "blocked", "building", "unblocked by the Operator");
          return;
        }
        if (state.blockedFrom === "risk" || state.blockedFrom === "automerge") {
          // Milestone 4 design 7.5: classify again; risk.json of the same head is reused.
          await writeRunState(d.runLog, ctx.ref, {
            ...base,
            ...(text !== undefined ? { operatorInstructions: text } : {}),
          });
          await moveTask(ctx, "blocked", "risk", "unblocked by the Operator");
          return;
        }
        if (state.blockedFrom === "reviewing" || state.blockedFrom === "approving") {
          const round = state.reviewRound ?? 1;
          const verdict = await readVerdict(ctx, round);
          if (verdict?.decision === "changes_requested") {
            // The round limit (design 8.5): fix the last verdict. Rounds keep numbering, which
            // starts a fresh cycle of maxApprovalRounds.
            await writeRunState(d.runLog, ctx.ref, {
              ...without(base, "lastCiFailure"),
              ...(text !== undefined ? { operatorInstructions: text } : {}),
              fixRound: round,
              attempt: 1,
            });
            await moveTask(ctx, "blocked", "building", "unblocked by the Operator");
            return;
          }
          // A failed reviewer, approver, or budget (design 8.5): retry the review round, which
          // reuses every valid artifact. Instructions go to the next builder run only.
          await writeRunState(d.runLog, ctx.ref, {
            ...base,
            ...(text !== undefined ? { operatorInstructions: text } : {}),
          });
          await moveTask(ctx, "blocked", "reviewing", "unblocked by the Operator");
          return;
        }
        await writeRunState(d.runLog, ctx.ref, {
          ...base,
          ...(text !== undefined ? { pendingFeedback: text } : {}),
        });
        await moveTask(ctx, "blocked", "analyzing", "unblocked by the Operator");
      }),

    reduceScope: (tenantId, taskId, input) =>
      withTaskLock(d, ref(tenantId, taskId), (ctx, record) => reduceScopeNow(ctx, record, input)),

    acceptFindings: (tenantId, taskId, input) =>
      withTaskLock(d, ref(tenantId, taskId), (ctx, record) => acceptNow(ctx, record, input)),

    cancel: (tenantId, taskId, by) =>
      withTaskLock(d, ref(tenantId, taskId), async (ctx, record) => {
        if (TERMINAL_STATES.has(record.state)) {
          throw new Error(`${taskId} is already ${record.state}`);
        }
        await moveTask(ctx, record.state, "cancelled", `Cancelled by ${by}`);
        await markTaskPreviewsRemoved(ctx, "cancelled");
        // Milestone 7 design 5.5: the files are free; tasks behind it may start.
        const started = await releaseAndPromote(ctx, "cancelled");
        const state = await requireRunState(d.runLog, ctx.ref);
        if (state.workspace) {
          const project = await d.projects.get({
            tenantId: ctx.task.tenantId,
            projectId: ctx.task.projectId,
          });
          if (project) {
            await d.host.removeWorkspace(project, state.workspace, { deleteBranchIfEmpty: true });
          }
        }
        return { started };
      }),

    skipTurn: (tenantId, taskId, by) =>
      withTaskLock(d, ref(tenantId, taskId), (ctx) => skipTurnNow(ctx, by)),

    tickTurns: (tenantId) => new TurnKeeper(d, tenantId).tick(),

    finishTurn: async (tenantId, taskId) => {
      const row = await d.claims?.get(ref(tenantId, taskId));
      if (row?.status !== "holding") return false;
      return finishTurnMove(d, row);
    },

    blockByFactory: (tenantId, taskId, note, options = {}) =>
      withTaskLock(d, ref(tenantId, taskId), async (ctx, record) => {
        if (record.state === "blocked" || TERMINAL_STATES.has(record.state)) return record;
        if (options.crashLimit) {
          await recordFailure(ctx, {
            kind: "crash_limit",
            step: record.state,
            reason: `the run stopped unexpectedly while ${record.state}`,
            summary: `The run stopped unexpectedly ${options.crashLimit.abandons} times in a row while ${record.state}`,
          });
        }
        await block(ctx, record.state, note);
        return (await d.store.get(tenantId, taskId)) ?? record;
      }),

    addBudget: (tenantId, taskId, usd, by) =>
      withTaskLock(d, ref(tenantId, taskId), async (ctx, record) => {
        if (!(usd > 0)) throw new Error("The added budget must be a positive number of USD");
        if (TERMINAL_STATES.has(record.state)) {
          throw new Error(`${taskId} is already ${record.state}`);
        }
        const before = record.task.budgetUsd;
        const after = Math.round((before + usd) * 100) / 100;
        const patched = await d.store.patchTask(tenantId, taskId, { budgetUsd: after });
        await d.runLog.writeJson(ctx.ref, "task.json", patched.task, "internal");
        await writeCost(d.runLog, ctx.ref, patched.task);
        await event(
          { ...ctx, task: patched.task },
          {
            type: "notice",
            note: `Budget raised by ${by} by $${usd.toFixed(2)}: $${before.toFixed(2)} to $${after.toFixed(2)}`,
            data: { by, addedUsd: usd, budgetUsd: after },
          },
        );
        return patched;
      }),

    approveChange: (tenantId, taskId, input) =>
      withTaskLock(d, ref(tenantId, taskId), (ctx) => approveNow(ctx, input)),

    rejectChange: (tenantId, taskId, input) =>
      withTaskLock(d, ref(tenantId, taskId), (ctx) => rejectNow(ctx, input)),

    applyBrain: (tenantId, taskId, input) =>
      withTaskLock(d, ref(tenantId, taskId), async (ctx) => {
        if (!(await readProposal(ctx))) {
          throw new Error(`${taskId} has no brain entries proposed`);
        }
        const project = await d.projects.get({
          tenantId: ctx.task.tenantId,
          projectId: ctx.task.projectId,
        });
        if (!project) throw new Error(`Project ${ctx.task.projectId} is not registered`);
        const switches = await learningSwitches(ctx, project);
        const statuses: EntryStatus[] | undefined =
          input.only === "pending_apply" ? ["pending_apply"] : undefined;
        return applyBrainChange(ctx, {
          actor: "operator",
          decidedBy: input.decidedBy,
          autoApply: switches.autoApply,
          ...(input.entryIds !== undefined ? { entryIds: input.entryIds } : {}),
          ...(input.comments !== undefined ? { comments: input.comments } : {}),
          ...(statuses !== undefined ? { statuses } : {}),
        });
      }),

    rejectBrain: (tenantId, taskId, input) =>
      withTaskLock(d, ref(tenantId, taskId), (ctx) => rejectBrainEntries(ctx, input)),

    intake: (item, channel) => intakeItem(d, item, channel),

    pollIntake: async () => {
      const channels = d.intakeChannels ?? [];
      if (channels.length === 0) return { created: [], existing: [], refused: [] };
      if (!d.intakeCursors) throw new Error("Intake needs a cursor store, which is not configured");
      return pollIntake(d, channels, d.intakeCursors);
    },

    intakeChannels: deps.intakeChannels ?? [],

    requestPreview: (tenantId, taskId, by) => requestPreviewImpl(d, ref(tenantId, taskId), by),

    addPreviewFeedback: (tenantId, taskId, input) => addFeedback(d, ref(tenantId, taskId), input),

    revertBrain: (tenantId, taskId, input) =>
      withTaskLock(d, ref(tenantId, taskId), async (ctx) => {
        if (!(await readProposal(ctx))) {
          throw new Error(`${taskId} has no brain entries proposed`);
        }
        return revertBrainChange(ctx, input);
      }),

    learn: (tenantId, taskId, input) =>
      withTaskLock(d, ref(tenantId, taskId), async (ctx, record) => {
        if (record.state !== "done") {
          throw new Error(
            `${taskId} is not done (state ${record.state}); only a done task can learn again`,
          );
        }
        let current = ctx;
        if (input.addBudgetUsd !== undefined) {
          const usd = input.addBudgetUsd;
          if (!(usd > 0)) throw new Error("The added budget must be a positive number of USD");
          const before = record.task.budgetUsd;
          const after = Math.round((before + usd) * 100) / 100;
          const patched = await d.store.patchTask(tenantId, taskId, { budgetUsd: after });
          await d.runLog.writeJson(ctx.ref, "task.json", patched.task, "internal");
          await writeCost(d.runLog, ctx.ref, patched.task);
          current = { ...ctx, task: patched.task };
          const money = (n: number) => `USD ${n.toFixed(2)}`;
          await event(current, {
            type: "notice",
            note: `Budget raised by ${input.by} by ${money(usd)}: ${money(before)} to ${money(after)}`,
            data: { by: input.by, addedUsd: usd, budgetUsd: after },
          });
        }
        const run = await runLearning(current, { mode: "learn" });
        if (run.kind === "park") {
          throw new LearnRefusedError(
            `${taskId}: the daily cap is reached; try again after midnight`,
            "daily_cap",
          );
        }
        return run.learning;
      }),
  };
}
