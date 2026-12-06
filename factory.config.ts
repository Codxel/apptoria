import { defineFactoryConfig } from "@apptoria/core";

/**
 * Models, budgets, and limits per machine. Model choices follow section 4.1 of
 * docs/architecture.md and decisions 0002 and 0012. Change a model here, never in a machine.
 */
const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const FABLE = "claude-fable-5-2";

export default defineFactoryConfig({
  machines: {
    normalizer: { model: HAIKU, effort: "low", maxBudgetUsd: 0.1, maxTurns: 3 },
    // Product Supervisor: Fable 5.2 with a refusal fallback to Opus 5.5 (decision 0012).
    supervisor: { model: FABLE, fallbackModel: OPUS, effort: "high", maxBudgetUsd: 3 },
    builder: { model: OPUS, effort: "xhigh", maxBudgetUsd: 5 },
    previewNote: { model: SONNET, effort: "low", maxBudgetUsd: 0.25 },
    securityReviewer: { model: OPUS, effort: "high", maxBudgetUsd: 1 },
    uxReviewer: { model: SONNET, effort: "medium", maxBudgetUsd: 0.5 },
    uiReviewer: { model: OPUS, effort: "medium", maxBudgetUsd: 1 },
    codeReviewer: { model: SONNET, effort: "medium", maxBudgetUsd: 0.5 },
    approver: { model: OPUS, effort: "high", maxBudgetUsd: 0.5 },
    riskClassifier: { model: OPUS, effort: "medium", maxBudgetUsd: 0.25 },
    brainWriter: { model: SONNET, effort: "medium", maxBudgetUsd: 0.5 },
  },
  limits: {
    taskBudgetUsd: 10,
    maxConcurrentTasks: 3,
    maxCiAttempts: 3,
    maxApprovalRounds: 3,
    maxTaskDurationMinutes: 300,
    answerReminderDays: 7,
    answerBlockDays: 14,
  },
});
