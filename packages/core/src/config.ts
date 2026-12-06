import { z } from "zod";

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

export const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

export const MachineConfigSchema = z.object({
  /** Exact model ID, for example `claude-opus-5-5`. */
  model: z.string().regex(/^claude-[a-z0-9-]+$/),
  /** Model used when the main one refuses or is unavailable. */
  fallbackModel: z
    .string()
    .regex(/^claude-[a-z0-9-]+$/)
    .optional(),
  effort: EffortSchema.optional(),
  /** Spend cap for one run of this machine. */
  maxBudgetUsd: z.number().positive(),
  maxTurns: z.number().int().positive().optional(),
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
    }),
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
