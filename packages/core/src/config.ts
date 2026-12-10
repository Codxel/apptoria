import { z } from "zod";
import { CommitAuthorSchema } from "./commit-author.js";
import { PREVIEW_DEFAULT_MODES } from "./task.js";

/** Every machine that runs a model. See section 4 of docs/architecture.md. */
export const MACHINES = [
  "normalizer",
  "supervisor",
  "builder",
  "previewNote",
  "securityReviewer",
  "uxReviewer",
  "uiReviewer",
  "codeReviewer",
  "approver",
  "riskClassifier",
  "brainWriter",
] as const;
export const MachineSchema = z.enum(MACHINES);
export type Machine = z.infer<typeof MachineSchema>;

/**
 * Step classes with a budget reserve (milestone 8 item 15, decision 0028): a step starts only when
 * the task has at least the reserve of its class left.
 */
export const STEP_CLASSES = [
  "analysis",
  "plan",
  "light",
  "refresh",
  "adjust",
  "build",
  "fix",
  "reviewer",
  "approver",
  "scope",
  "risk",
  "learning",
  "previewNote",
  "answer",
] as const;
export const StepClassSchema = z.enum(STEP_CLASSES);
export type StepClass = z.infer<typeof StepClassSchema>;

/** Task kinds, repeated here so the config does not import the task module. */
const BUDGET_KINDS = ["feature", "bugfix", "chore", "new_project", "brain"] as const;

export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

/** Provider name, for example `anthropic`. `fake` is reserved for the scripted test engine. */
export const ProviderNameSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/)
  .refine((name) => name !== "fake", {
    message:
      '"fake" is reserved for the scripted engine; select it with APPTORIA_AGENT_RUNNER=fake',
  });

/** A provider and a model. Model ids are checked by the provider's engine, not here (decision 0016). */
export const EngineRefSchema = z.strictObject({
  provider: ProviderNameSchema,
  model: z.string().min(1),
});
export type EngineRef = z.infer<typeof EngineRefSchema>;

export const MachineConfigSchema = z.strictObject({
  /** Provider of the engine that runs this machine, for example `anthropic`. */
  provider: ProviderNameSchema,
  /** Exact model id for that provider, for example `claude-opus-5-5`. */
  model: z.string().min(1),
  /** Provider and model used once when the main one refuses. */
  fallback: EngineRefSchema.optional(),
  effort: EffortSchema.optional(),
  /** Spend cap for one run of this machine. */
  maxBudgetUsd: z.number().positive(),
  maxTurns: z.number().int().positive().optional(),
  /** Options only one provider understands. Checked by that provider's engine. */
  providerOptions: z.record(z.string(), z.unknown()).optional(),
});
export type MachineConfig = z.infer<typeof MachineConfigSchema>;

export const FactoryConfigSchema = z
  .object({
    machines: z.record(MachineSchema, MachineConfigSchema),
    limits: z.object({
      /** Default spend cap for a whole task (`Task.budgetUsd`). */
      taskBudgetUsd: z.number().positive(),
      maxConcurrentTasks: z.number().int().min(1),
      maxCiAttempts: z.number().int().min(1),
      maxApprovalRounds: z.number().int().min(1),
      maxTaskDurationMinutes: z.number().int().min(1),
      /** Days without answers before a reminder, and before the task is blocked. */
      answerReminderDays: z.number().int().min(1),
      answerBlockDays: z.number().int().min(1),
      /** Reviewers that run at the same time (default 4). */
      maxParallelReviews: z.number().int().min(1).max(4).optional(),
      /**
       * Factory spend cap per local day, all tasks together (milestone 3 design 8). Unset means
       * no cap; `APPTORIA_DAILY_BUDGET_USD` overrides it.
       */
      dailyBudgetUsd: z.number().positive().optional(),
    }),
    /**
     * Task budgets (milestone 8 items 15 and 23, decision 0028). `stepReserveUsd` overrides the
     * reserve of a step class (`STEP_RESERVE_USD` in the orchestrator); `defaultByKind` overrides
     * the default budget of a task kind (`DEFAULT_BUDGET_BY_KIND`). `limits.taskBudgetUsd` stays
     * the fallback for a kind neither lists.
     */
    budget: z
      .strictObject({
        stepReserveUsd: z.partialRecord(StepClassSchema, z.number().min(0)).optional(),
        defaultByKind: z.partialRecord(z.enum(BUDGET_KINDS), z.number().positive()).optional(),
      })
      .optional(),
    /** Notifications (milestone 8 item 28). */
    notifications: z
      .strictObject({
        /**
         * Desktop notifications from the runner (default true): a toast on Windows when a task
         * waits for the Operator, is blocked, or is done, and when the day's spend passes 80
         * percent of the daily cap. `APPTORIA_NOTIFICATIONS=off` turns them off for a session.
         */
        desktop: z.boolean().optional(),
      })
      .optional(),
    /** Supervisor settings (milestone 8 item 18). */
    supervisor: z
      .strictObject({
        /** Small tasks take the light analysis and plan (default true). */
        lightPath: z.boolean().optional(),
      })
      .optional(),
    /** Background runner settings (milestone 3 design 3.3); defaults in `RUNNER_DEFAULTS`. */
    runner: z
      .strictObject({
        pollMs: z.number().int().min(10).optional(),
        leaseSeconds: z.number().int().min(10).optional(),
        maxAbandons: z.number().int().min(1).optional(),
        /** A crashed run is retried after this many seconds times the abandon count. */
        crashRetrySeconds: z.number().min(0).optional(),
      })
      .optional(),
    /** Backup retention and the daily backup (milestone 3 design 9). */
    backup: z
      .strictObject({
        /** Complete local backups kept (default 7). */
        keep: z.number().int().min(1).optional(),
        /** Backups kept in the off-machine folder (default 30). */
        keepOffMachine: z.number().int().min(1).optional(),
        /** Hours between daily backups from the runner (default 24). */
        intervalHours: z.number().positive().optional(),
      })
      .optional(),
    /**
     * Risk classification and automatic merge (milestone 4 design 3.5); defaults in
     * `RISK_DEFAULTS`. Automatic merge also needs the environment, the product, and the task.
     */
    risk: z
      .strictObject({
        autoMerge: z.boolean().optional(),
        /** Do not call the model when the rules already say high. */
        skipModelWhenRulesHigh: z.boolean().optional(),
        /** Install the merge hooks in every product repo. */
        installHook: z.boolean().optional(),
        /** Longest patch the model sees, in characters. */
        maxPatchChars: z.number().int().min(1000).optional(),
        /** More changed lines than this is medium risk. */
        mediumLines: z.number().int().min(1).optional(),
        /** More files than this is medium risk. */
        mediumFiles: z.number().int().min(1).optional(),
        /** A bounded medium change merges on its own (milestone 8 item 13, decision 0027). */
        boundedMediumAutoMerge: z.boolean().optional(),
      })
      .optional(),
    /**
     * Learning after a merge (milestone 5 design 3.6); defaults in `LEARNING_DEFAULTS`. Applying
     * on its own also needs automatic merge on at every level of milestone 4.
     */
    learning: z
      .strictObject({
        enabled: z.boolean().optional(),
        autoApply: z.boolean().optional(),
        maxLessonsPerTask: z.number().int().min(0).optional(),
        maxDecisionsPerTask: z.number().int().min(0).optional(),
        maxGlossaryPerTask: z.number().int().min(0).optional(),
        maxConventionsPerTask: z.number().int().min(0).optional(),
        maxActiveLessons: z.number().int().min(1).optional(),
        maxPendingEntries: z.number().int().min(1).optional(),
        /** Longest patch the brain writer sees, in characters. */
        maxPatchChars: z.number().int().min(1000).optional(),
        decisionIndexLines: z.number().int().min(1).optional(),
        otherPathLines: z.number().int().min(1).optional(),
        guidanceLines: z.number().int().min(0).optional(),
        guidanceChars: z.number().int().min(100).optional(),
        /** Records of one signature in a product before it is worth a lesson. */
        guidanceRepeat: z.number().int().min(1).optional(),
        /** Tasks with the same model_output failure before it counts as a defect. */
        defectRepeatTasks: z.number().int().min(2).optional(),
        maxFailuresInInput: z.number().int().min(1).optional(),
      })
      .optional(),
    /**
     * Local previews (milestone 6 design 3.6); defaults in `PREVIEW_DEFAULTS`.
     * `APPTORIA_PREVIEWS=off` turns them off for one session.
     */
    previews: z
      .strictObject({
        enabled: z.boolean().optional(),
        /**
         * Default mode of a new task when neither `--previews` nor the product sets one
         * (milestone 8 item 35, default `auto`); `by_kind` is the milestone 6 rule.
         */
        defaultMode: z.enum(PREVIEW_DEFAULT_MODES).optional(),
        /** Previews running at once (default 3). */
        maxRunning: z.number().int().min(1).optional(),
        /** Ports the previews listen on, `[from, to]` (default 4300 to 4399). */
        portRange: z
          .tuple([z.number().int().min(1024).max(65535), z.number().int().min(1024).max(65535)])
          .refine(([from, to]) => from <= to, {
            message: "portRange must be [from, to] with from <= to",
          })
          .optional(),
        /** Days a preview is kept (default 14). */
        maxAgeDays: z.number().int().min(1).optional(),
        /** Preview worktrees kept on disk (default 6); at least maxRunning. */
        maxWorktrees: z.number().int().min(1).optional(),
        readyTimeoutMs: z.number().int().min(1000).optional(),
        installTimeoutMs: z.number().int().min(1000).optional(),
        seedTimeoutMs: z.number().int().min(1000).optional(),
        /** How long `apptoria preview --open` waits for a start. */
        openWaitMs: z.number().int().min(0).optional(),
        /** Stop a preview that answers on an address other than loopback (default true). */
        requireLoopback: z.boolean().optional(),
        /** Most steps in a "what to test" note (default 8). */
        noteMaxSteps: z.number().int().min(1).optional(),
      })
      .refine((p) => (p.maxWorktrees ?? 6) >= (p.maxRunning ?? 3), {
        message: "previews.maxWorktrees must be at least previews.maxRunning",
        path: ["maxWorktrees"],
      })
      .optional(),
    /**
     * File turns (milestone 7 design 3.6); defaults in `TURN_DEFAULTS`. `APPTORIA_TURNS=off`
     * turns them off for one session.
     */
    turns: z
      .strictObject({
        enabled: z.boolean().optional(),
        /** Most entries one claim holds (default 200). */
        maxEntries: z.number().int().min(1).max(400).optional(),
        /** Longest note of what changed since the plan, in characters (default 12,000). */
        noteMaxChars: z.number().int().min(500).optional(),
        /** Longest part of that note for one file (default 3,000). */
        noteMaxFileChars: z.number().int().min(200).optional(),
        /** New plans after a wait found the plan invalid (default 1). */
        maxReplans: z.number().int().min(0).optional(),
        /** Hours a task waits behind one that waits for the Operator before a notice (default 24). */
        staleNoticeHours: z.number().positive().optional(),
      })
      .optional(),
    /**
     * Merge-time sync (milestone 7 design 3.6); defaults in `SYNC_DEFAULTS`. `APPTORIA_SYNC=off`
     * turns it off for one session.
     */
    sync: z
      .strictObject({
        enabled: z.boolean().optional(),
        /** Syncs per task before it waits for the Operator (default 3). */
        maxPerTask: z.number().int().min(0).optional(),
        /** How long a merge waits for the product merge lock (default 60 s). */
        lockWaitMs: z.number().int().min(0).optional(),
        /** Timeout of the install after a sync (default 10 minutes). */
        installTimeoutMs: z.number().int().min(1000).optional(),
      })
      .optional(),
    /**
     * Product settings (milestone 8 item 25). `commitAuthor` signs every commit the factory and
     * the builder make in a product; `brain/factory.json` `commitAuthor` wins for one product.
     * Without either, the product repo's own git identity, then `Developer <dev@localhost>`.
     */
    product: z
      .strictObject({
        commitAuthor: CommitAuthorSchema.optional(),
      })
      .optional(),
  })
  .refine((c) => c.limits.answerBlockDays > c.limits.answerReminderDays, {
    message: "answerBlockDays must be greater than answerReminderDays",
    path: ["limits", "answerBlockDays"],
  });
export type FactoryConfig = z.infer<typeof FactoryConfigSchema>;

/** Identity helper with type checking for `factory.config.ts`. */
export function defineFactoryConfig(config: FactoryConfig): FactoryConfig {
  return FactoryConfigSchema.parse(config);
}
