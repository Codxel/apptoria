export { planApprovalReasons, SENSITIVE_PATH_PATTERNS } from "./approval-rules.js";
export {
  activeDurationMs,
  addBudgetCommand,
  addBudgetUsd,
  backfillSpend,
  budgetNote,
  capFor,
  checkLimits,
  computeCost,
  cutStepNote,
  dailyCapNote,
  dailyCapUsd,
  dailyCapWithSource,
  dailyGate,
  isMetaPath,
  MIN_STEP_BUDGET_USD,
  nextLocalMidnight,
  readMetas,
  remaining,
  reserveFor,
  reserveNote,
  STEP_RESERVE_USD,
  spent,
  startOfLocalDay,
  stepReserve,
  toSpendEntry,
  writeCost,
} from "./budget.js";
export { mergeGateNote, NOT_CONFIGURED_CAPTURER, type OrchestratorDeps } from "./context.js";
export { type DriveOptions, HANDLERS, TaskLockedError } from "./driver.js";
export {
  ACCEPT_STATES,
  type AcceptInput,
  AcceptRefusedError,
  type AcceptResult,
  type FindingList,
  type ListedFinding,
  listFindings,
} from "./handlers/accept.js";
export {
  approvedNote,
  isLastRoundOfCycle,
  RULE_APPROVE_REASONING,
  settleAcceptedVerdict,
} from "./handlers/approving.js";
export { autoMergedNote } from "./handlers/automerge.js";
export { MAX_DENIED_TOOL_CALLS, TRIPWIRE_NOTE } from "./handlers/building.js";
export {
  LearnRefusedError,
  learningNote,
  MERGED_NOTE,
  NOTHING_TO_RECORD,
  RELEARN_STATUSES,
} from "./handlers/closing.js";
export { isLastAttemptOfCycle, nextCycleAttempt } from "./handlers/cursor.js";
export {
  type ApproveRefusal,
  type ApproveResult,
  commentParagraphs,
  DECISION_STATES,
  type OperatorDecisionInput,
} from "./handlers/decision.js";
export type { CreateTaskInput } from "./handlers/intake.js";
export {
  BRAIN_LOCK_WAIT_MS,
  type BrainApplyRefusal,
  type BrainApplyResult,
  type BrainRevertRefusal,
  type BrainRevertResult,
  decisionRisk,
  type MergeOutcome,
  type MergeRefusal,
} from "./handlers/merge.js";
export { NOTHING_TO_CHANGE_PREFIX, nothingToChangeNote } from "./handlers/nothing.js";
export { paths as RUN_PATHS } from "./handlers/paths.js";
export type { PlanDecision } from "./handlers/plan.js";
export { handlePreviewing } from "./handlers/previewing.js";
export {
  type ReduceScopeInput,
  ReduceScopeRefusedError,
  type ReduceScopeResult,
  reduceFolder,
} from "./handlers/reduce.js";
export {
  DEFAULT_PARALLEL_REVIEWS,
  DEFAULT_UI_READY_TIMEOUT_MS,
  MAX_SCREENSHOTS,
} from "./handlers/reviewing.js";
export {
  firstRiskReason,
  MERGE_BUSY_REASON,
  NOT_RUN_REASON,
  RULES_HIGH_REASON,
  riskNote,
} from "./handlers/risk.js";
export { type BuildUnit, currentUnit, fixUnitId } from "./handlers/unit.js";
export { noChangeReason, reviewingNote } from "./handlers/verifying.js";
export {
  collectLearningInput,
  LEARNING_SIGNALS,
  type LearningSignal,
  learningSignals,
  relatedEntries,
} from "./learning/collect.js";
export {
  FAILURES_FILE,
  type FailureInput,
  failureHistory,
  failureRoots,
  groupDenials,
  recordFailure,
} from "./learning/failures.js";
export {
  acknowledgeIntake,
  INTAKE_POLL_LIMIT,
  INTAKE_POLL_MS,
  IntakeRefusedError,
  type IntakeResult,
  intakeItem,
  intakePollJob,
  type PollSummary,
  pollIntake,
} from "./learning/intake.js";
export { answerQuotes, buildProposal, evidenceNotes } from "./learning/proposal.js";
export {
  OUTSIDE_PATH,
  refusalAllowedNow,
  scrubRefusedCall,
  WORKTREE_TOKEN,
  withRecheckedCode,
} from "./learning/recheck.js";
export {
  operatorDecisionViews,
  readAccepted,
  readInstructions,
  recordInstruction,
} from "./operator.js";
export {
  type BlockByFactoryOptions,
  type BrainApplyInput,
  type CancelResult,
  createOrchestrator,
  type LearnInput,
  type Orchestrator,
} from "./orchestrator.js";
export { advance, afterGreen, duePreview } from "./preview/advance.js";
export {
  markPreviewsRemoved,
  markTaskPreviewsRemoved,
  recordPreviewFailures,
} from "./preview/cleanup.js";
export { type PreviewFacts, readPreviewFacts } from "./preview/facts.js";
export {
  type AddFeedbackInput,
  type AddFeedbackResult,
  addFeedback,
  type PendingFeedbackEntry,
  pendingFeedback,
  planReasons,
  sendFeedbackToAnalysis,
  specBeforeFeedback,
} from "./preview/feedback.js";
export {
  LOCAL_PREVIEW_HOST,
  localDate,
  markRequestUsed,
  PREVIEW_PREFIX,
  pendingRequest,
  previewIncrement,
  previewsEnabled,
  publishPreview,
} from "./preview/publish.js";
export { latestVerified, type PreviewRequestResult } from "./preview/request.js";
export { PreviewSupervisor, type PreviewSupervisorDeps } from "./preview/supervisor.js";
export { leakNote, writeClientArtifact } from "./publish.js";
export { CLIENT_LABELS, clientLabels } from "./render/i18n.js";
export { renderPlanClient } from "./render/plan-client.js";
export { renderPlanInternal, sourceReference } from "./render/plan-internal.js";
export { renderQuestionnaireText, toClientQuestionnaire } from "./render/questionnaire.js";
export { renderSpecMarkdown } from "./render/spec-md.js";
export { type Allowance, splitAllowance } from "./review/allowance.js";
export {
  buildReviewBundle,
  bundleCi,
  type HostDiff,
  isLockfile,
  MAX_FILE_DIFF,
  MAX_INLINE_DIFF,
  MAX_TEST_TAIL,
  shapeDiff,
  splitPatch,
  withheldReason,
} from "./review/bundle.js";
export {
  carriedReview,
  NO_UI_REASON,
  planReviewers,
  type ReviewerPlan,
  skippedReview,
} from "./review/rerun.js";
export {
  type ReviewRound,
  type ReviewRoundEntry,
  type ReviewSummary,
  type ReviewSummaryDeps,
  reviewSummary,
  SEVERITY_ORDER,
} from "./review/summary.js";
export { detectUi, isUiPath, UI_EXTENSIONS } from "./review/ui-detect.js";
export { type ProductRisk, readProductRisk, riskSettings } from "./risk/assess.js";
export {
  evaluateMergeGate,
  type MergeGateAnswer,
  type MergeGateQueryDeps,
  taskIdOfBrainBranch,
  taskIdOfBranch,
} from "./risk/gate-query.js";
export {
  initialRunState,
  RUN_STATE_PATH,
  readRunState,
  writeRunState,
} from "./run-state.js";
export {
  DAILY_SPEND_ALERT_SHARE,
  type DesktopAlertKind,
  DesktopAlerts,
  type DesktopAlertText,
  dailySpendAlertText,
  taskAlertText,
} from "./runner/desktop-alerts.js";
export {
  deferBriefly,
  type ExitDeps,
  handleAbandon,
  handleExit,
  LOCKED_RETRY_MS,
  type RunnerSettings,
  runnerSettings,
  settledNotice,
} from "./runner/exits.js";
export {
  every,
  HOUR_MS,
  Housekeeping,
  type HousekeepingJob,
} from "./runner/housekeeping.js";
export {
  type LoopDeps,
  type LoopState,
  newLoopState,
  runLoop,
  runnerTick,
  type StopMode,
  type TickOptions,
  type TickResult,
} from "./runner/loop.js";
export { isRunnable, RUNNABLE_STATES } from "./runner/runnable.js";
export {
  ANSWER_REMINDER_KIND,
  checkStaleWaits,
  type StaleWaitDeps,
  staleWaitsJob,
} from "./runner/stale-waits.js";
export { CarryRefused, carryApproval, syncRoundOf } from "./sync/carry.js";
export { SYNC_INSTRUCTIONS, type SyncAnswer, syncBeforeGate } from "./sync/sync.js";
export {
  ALLOWED_TRANSITIONS,
  appendEvent,
  ConcurrentTransitionError,
  canTransition,
  move,
} from "./transitions.js";
export {
  announceOverlap,
  type EnterMode,
  enterBuild,
  growClaim,
  pathsText,
  readTurnProductConfig,
  TURN_PREFIX,
  turnsOffReason,
} from "./turns/enter.js";
export {
  finishTurnMove,
  promoteWaiting,
  releaseAndPromote,
  releaseClaim,
  type SkipTurnResult,
  type TurnCause,
  TurnRefusedError,
} from "./turns/promote.js";
export { type BuildStart, prepareBuildStart } from "./turns/start.js";
export { TurnKeeper } from "./turns/tick.js";
export {
  discoverVerification,
  NO_TEST_COMMAND,
  type VerifyPlan,
} from "./verify/discover.js";
export { runChecks } from "./verify/run-checks.js";
