import { defineFactoryConfig } from "@apptoria/core";

/**
 * Models, budgets, and limits per machine. Model choices follow section 4.1 of
 * docs/architecture.md and decisions 0002, 0012, and 0016. Change a model here, never in a machine.
 */
const OPUS = "claude-opus-5-5";
const SONNET = "claude-sonnet-5-5";
const HAIKU = "claude-haiku-5-5";
const FABLE = "claude-fable-5-2";

/** Every machine names a provider and a model (decision 0016). Anthropic is the only engine today. */
const claude = (model: string) => ({ provider: "anthropic", model });

export default defineFactoryConfig({
  machines: {
    normalizer: { ...claude(HAIKU), effort: "low", maxBudgetUsd: 0.1, maxTurns: 3 },
    // Product Supervisor: Fable 5.2 with a refusal fallback to Opus 5.5 (decision 0012).
    supervisor: { ...claude(FABLE), fallback: claude(OPUS), effort: "high", maxBudgetUsd: 3 },
    builder: { ...claude(OPUS), effort: "xhigh", maxBudgetUsd: 5 },
    previewNote: { ...claude(SONNET), effort: "low", maxBudgetUsd: 0.25 },
    securityReviewer: { ...claude(OPUS), effort: "high", maxBudgetUsd: 1, maxTurns: 40 },
    uxReviewer: { ...claude(SONNET), effort: "medium", maxBudgetUsd: 0.5, maxTurns: 40 },
    uiReviewer: { ...claude(OPUS), effort: "medium", maxBudgetUsd: 1, maxTurns: 40 },
    codeReviewer: { ...claude(SONNET), effort: "medium", maxBudgetUsd: 0.5, maxTurns: 40 },
    approver: { ...claude(OPUS), effort: "high", maxBudgetUsd: 0.5, maxTurns: 8 },
    riskClassifier: { ...claude(OPUS), effort: "medium", maxBudgetUsd: 0.75, maxTurns: 3 },
    brainWriter: { ...claude(SONNET), effort: "medium", maxBudgetUsd: 0.5, maxTurns: 12 },
  },
  limits: {
    taskBudgetUsd: 10,
    maxConcurrentTasks: 3,
    maxCiAttempts: 3,
    maxApprovalRounds: 3,
    maxTaskDurationMinutes: 300,
    answerReminderDays: 7,
    answerBlockDays: 14,
    // Factory spend cap per local day, all tasks together (decision 0021).
    // APPTORIA_DAILY_BUDGET_USD overrides it; 0 or off there means no cap.
    dailyBudgetUsd: 30,
  },
});
