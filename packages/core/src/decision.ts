import { z } from "zod";
import { RiskLevelSchema, RiskModelResultSchema } from "./risk.js";

/** The risk a merge decision was made under (milestone 4 design 3.4). */
export const DecisionRiskSchema = z.strictObject({
  final: RiskLevelSchema,
  rules: RiskLevelSchema,
  /** Null unless the classifier answered. */
  model: RiskLevelSchema.nullable(),
  modelStatus: RiskModelResultSchema.shape.status,
  gate: z.enum(["success", "action_required"]),
  /** A medium change the bounded check let merge on its own (milestone 8 item 13). */
  boundedMedium: z.boolean().optional(),
});
export type DecisionRisk = z.infer<typeof DecisionRiskSchema>;

/**
 * `06-risk/decision.json` (latest) and one line per decision in `06-risk/decisions.jsonl`: what
 * the Operator decided about a reviewed change, or the factory's automatic merge of a low-risk
 * change (milestone 3 design 3.4, milestone 4 design 3.4). `merge` is set once the change is
 * merged.
 */
export const MergeDecisionSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    taskId: z.string(),
    decision: z.enum(["approved", "changes_requested", "auto_merged"]),
    /** The Operator's name, or "factory". */
    decidedBy: z.string().min(1),
    role: z.enum(["operator", "factory"]),
    decidedAt: z.iso.datetime(),
    /** The reviewed head of the task branch the decision is about. */
    headSha: z.string(),
    comments: z.string().optional(),
    /**
     * The head the Operator approved, when the merged head is its sync (milestone 7 design 6.8):
     * `headSha` is then the synced head.
     */
    carriedFromHeadSha: z.string().optional(),
    /** Null only in milestone 3 records. */
    risk: DecisionRiskSchema.nullable(),
    merge: z
      .strictObject({
        baseBranch: z.string(),
        mergeSha: z.string(),
        strategy: z.literal("merge_commit"),
      })
      .optional(),
  })
  .refine((d) => (d.role === "factory") === (d.decision === "auto_merged"), {
    message: "only the factory merges automatically, and the factory only merges automatically",
    path: ["role"],
  })
  // The mandatory metric in data form: an automatic merge of anything but low risk, or medium risk
  // that passed the bounded check (milestone 8 item 13), does not parse.
  .refine(
    (d) =>
      d.decision !== "auto_merged" ||
      ((d.risk?.final === "low" || (d.risk?.final === "medium" && d.risk.boundedMedium === true)) &&
        d.risk.gate === "success"),
    {
      message:
        "an automatic merge needs final risk low, or medium within the bounds, and a successful gate",
      path: ["risk"],
    },
  );
export type MergeDecision = z.infer<typeof MergeDecisionSchema>;

/** Milestone 3 name, kept so milestone 3 code and records keep working. */
export const OperatorDecisionSchema = MergeDecisionSchema;
export type OperatorDecision = MergeDecision;
