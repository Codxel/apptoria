import { z } from "zod";
import { AudienceSchema } from "./audience.js";
import { MachineSchema } from "./config.js";
import { FailureCauseSchema } from "./failure.js";
import { RiskLevelSchema } from "./risk.js";
import { TaskStateSchema } from "./task.js";

export const StepSchema = z.enum([
  "normalize",
  "analyze",
  "plan",
  "build",
  "review",
  "approve",
  "scope",
  "risk",
  "learn",
  "preview_note",
  "interpret_answers",
]);
export type Step = z.infer<typeof StepSchema>;

export const TokensSchema = z.strictObject({
  input: z.number().int().min(0),
  output: z.number().int().min(0),
  cacheRead: z.number().int().min(0),
  cacheCreation: z.number().int().min(0),
});
export type Tokens = z.infer<typeof TokensSchema>;

export const StepResultSchema = z.enum([
  "success",
  "invalid_output",
  "refusal",
  "budget_exceeded",
  "max_turns",
  "error",
]);
export type StepResult = z.infer<typeof StepResultSchema>;

export const FallbackSchema = z.strictObject({
  from: z.string(),
  to: z.string(),
  reason: z.enum(["refusal", "unavailable"]),
  category: z.string().optional(),
});

/** `meta.json`: one per agent step attempt. */
export const StepMetaSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  step: StepSchema,
  machine: MachineSchema,
  mode: z.string().optional(),
  round: z.number().int().optional(),
  incrementId: z.string().optional(),
  attempt: z.number().int().min(1),
  /** Provider of the engine that ran this attempt. Absent in milestone 1 run folders. */
  provider: z.string().optional(),
  model: z.string(),
  modelsUsed: z.array(z.string()),
  fallback: FallbackSchema.optional(),
  promptVersion: z.string(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  durationMs: z.number().int().min(0),
  tokens: TokensSchema,
  costUsd: z.number().min(0),
  numTurns: z.number().int().min(0),
  result: StepResultSchema,
  error: z.string().optional(),
  deniedToolCalls: z.number().int().min(0),
  /** Why the attempt failed. Absent on success and in milestone 1 run folders. */
  cause: FailureCauseSchema.optional(),
  /** The refused tool calls of this attempt, by tool and rule (first 20). */
  denied: z
    .array(z.strictObject({ tool: z.string(), ruleId: z.string() }))
    .max(20)
    .optional(),
});
export type StepMeta = z.infer<typeof StepMetaSchema>;

/** One line of `events.jsonl`. */
export const RunEventSchema = z.strictObject({
  schemaVersion: z.literal(1),
  at: z.iso.datetime(),
  taskId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  /**
   * `turn` (milestone 7 design 3.5): data `status`, `behind`, `paths`, `skippedBy`.
   * `operator.accepted_finding` (milestone 8 design item 4): data `findingId`, `round`, `reason`.
   * `output.trimmed` (milestone 8 item 21): data `field`, `originalLength`, `limit`.
   * `commit.cleaned` (milestone 8 item 24): data `count`, `unit`, and the old and new head.
   */
  type: z.enum([
    "transition",
    "step_started",
    "step_finished",
    "hook_denied",
    "notice",
    "turn",
    "operator.accepted_finding",
    "output.trimmed",
    "commit.cleaned",
  ]),
  from: TaskStateSchema.nullable().optional(),
  to: TaskStateSchema.optional(),
  step: z.string().optional(),
  machine: MachineSchema.optional(),
  costUsd: z.number().optional(),
  note: z.string().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type RunEvent = z.infer<typeof RunEventSchema>;

/**
 * One line of `operator-instructions.jsonl` (milestone 8 design item 3): an instruction the Operator
 * gave with `resume --instructions`. Reviewers and the approver read every line, oldest first.
 */
export const OperatorInstructionSchema = z.strictObject({
  schemaVersion: z.literal(1),
  at: z.iso.datetime(),
  by: z.string(),
  text: z.string().min(1),
  /** The state the task was blocked from. */
  from: TaskStateSchema.optional(),
  /** The newest verdict round on disk when the decision was recorded. */
  afterVerdict: z.number().int().min(1).optional(),
});
export type OperatorInstruction = z.infer<typeof OperatorInstructionSchema>;

/** Run-log path of the Operator instructions. */
export const OPERATOR_INSTRUCTIONS_PATH = "operator-instructions.jsonl";

/** The decisions of a raw `operator-instructions.jsonl`, oldest first; torn lines are skipped. */
export function parseOperatorInstructions(text: string | undefined): OperatorInstruction[] {
  const out: OperatorInstruction[] = [];
  for (const line of (text ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = OperatorInstructionSchema.safeParse(JSON.parse(line));
      if (parsed.success) out.push(parsed.data);
    } catch {
      // A torn line is skipped.
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at));
}

/** `run.json`: the resume cursor. Lifecycle state itself lives in the task store. */
export const RunStateSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  workspace: z
    .strictObject({
      path: z.string(),
      branch: z.string(),
      baseRef: z.string(),
      baseSha: z.string(),
    })
    .optional(),
  /** Last started analysis round, 0 before the first. */
  round: z.number().int().min(0),
  roundStatus: z.enum(["none", "open", "analyzed", "answered", "planned"]),
  /** 0 until the first plan. */
  planVersion: z.number().int().min(0),
  /** Refinement comments or Operator instructions not yet consumed by the analysis. */
  pendingFeedback: z.string().optional(),
  /** Instructions for the builder after an unblock. */
  operatorInstructions: z.string().optional(),
  incrementIndex: z.number().int().min(0),
  attempt: z.number().int().min(1),
  /** Run-log path of the CI report the next builder attempt must fix. */
  lastCiFailure: z.string().optional(),
  blockedFrom: TaskStateSchema.optional(),
  /** Current review round. Undefined means 1, which covers milestone 1 tasks parked at `reviewing`. */
  reviewRound: z.number().int().min(1).optional(),
  /**
   * The round the current approval cycle started after (milestone 3 design 3.4): an Operator
   * change request starts a fresh cycle. The round limit is
   * `(round - cycleBase) % maxApprovalRounds === 0`. Undefined means 0.
   */
  cycleBase: z.number().int().min(0).optional(),
  /** Verdict round the current fix unit answers (`R<fixRound>`). */
  fixRound: z.number().int().min(1).optional(),
  /**
   * Set when preview feedback went to the analysis (milestone 6 design 9.2): how many increments
   * were built then. The plan step keeps them and the build resumes after them.
   */
  feedbackResume: z.strictObject({ builtCount: z.number().int().min(1) }).optional(),
  /** Preview feedback already sent to the analysis, as references like "P2/F1". */
  consumedFeedback: z.array(z.string()).optional(),
  /** The task was counted for the product's `every_n_tasks` counter. */
  previewCounted: z.boolean().optional(),
  /** Syncs made for this task (milestone 7 design 3.5). */
  syncCount: z.number().int().min(0).optional(),
  /** New plans after an invalid plan at build start (milestone 7 design 5.6). */
  replanCount: z.number().int().min(0).optional(),
  /**
   * The Operator approved a change whose default branch moved (milestone 7 design 6.8): it merges
   * under this approval after a sync that needed no builder, when the risk did not rise.
   */
  pendingApproval: z
    .strictObject({
      decidedBy: z.string().min(1),
      decidedAt: z.iso.datetime(),
      comments: z.string().optional(),
      reviewedHeadSha: z.string(),
      /** The risk the Operator approved; null when they decided before a classification. */
      risk: RiskLevelSchema.nullable(),
    })
    .optional(),
  /** `false` when the task was created with `--no-auto-merge`. Undefined means on. */
  autoMerge: z.boolean().optional(),
  /** The step failure that last blocked the task; cleared by a successful run of that step. */
  lastFailure: z
    .strictObject({
      step: StepSchema,
      machine: MachineSchema,
      cause: FailureCauseSchema,
      /** sha256 of the first error with digits removed. */
      fingerprint: z.string(),
      /** Consecutive times this exact failure blocked the task. */
      count: z.number().int().min(1),
      /** Spent on those failures. */
      costUsd: z.number().min(0),
    })
    .optional(),
});
export type RunState = z.infer<typeof RunStateSchema>;

/** `cost.json`, rewritten after every agent step. */
export const CostSummarySchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  budgetUsd: z.number(),
  totalUsd: z.number(),
  /** Tracked separately because the Supervisor runs on the most expensive model (decision 0012). */
  supervisorUsd: z.number(),
  byMachine: z.record(z.string(), z.number()),
  activeDurationMs: z.number().int().min(0),
});
export type CostSummary = z.infer<typeof CostSummarySchema>;

/** One line of `manifest.jsonl`: how every artifact, Markdown included, carries its audience. */
export const ArtifactEntrySchema = z.strictObject({
  path: z.string(),
  audience: AudienceSchema,
  sha256: z.string(),
  bytes: z.number().int().min(0),
  createdAt: z.iso.datetime(),
});
export type ArtifactEntry = z.infer<typeof ArtifactEntrySchema>;
