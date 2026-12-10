import { z } from "zod";
import { AnalysisPointSchema, AnalysisPointWireSchema, LanguageSchema } from "./analysis.js";
import { InternalQuestionSchema, InternalQuestionWireSchema } from "./questionnaire.js";

const analyzeShape = {
  /** Client-safe summary of the requirement. */
  summary: z.string().min(1),
  proposeClosing: z.boolean(),
  /** Client-safe note shown when closing with assumptions is proposed. */
  closingNote: z.string().optional(),
  /**
   * Client-safe reason, set only when the task has nothing to build: the product already does
   * what the request asks, or the answers say that nothing more is wanted. The task then closes
   * without a plan, a build, or a review (repeat trial of milestone 8). Absent otherwise.
   */
  nothingToChange: z.string().optional(),
};

/** What the Product Supervisor returns in analyze mode (wire schema, no refinements). */
export const SupervisorAnalyzeWireSchema = z.strictObject({
  ...analyzeShape,
  points: z.array(AnalysisPointWireSchema).min(1),
  questions: z.array(InternalQuestionWireSchema),
});

export const SupervisorAnalyzeOutputSchema = z.strictObject({
  ...analyzeShape,
  points: z.array(AnalysisPointSchema).min(1),
  questions: z.array(InternalQuestionSchema),
});
export type SupervisorAnalyzeOutput = z.infer<typeof SupervisorAnalyzeOutputSchema>;

/** `00-analysis/round-N/analysis.json`. */
export const AnalysisSchema = SupervisorAnalyzeOutputSchema.extend({
  schemaVersion: z.literal(1),
  audience: z.literal("internal"),
  taskId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  round: z.number().int().min(1),
  language: LanguageSchema,
  createdAt: z.iso.datetime(),
});
export type Analysis = z.infer<typeof AnalysisSchema>;
