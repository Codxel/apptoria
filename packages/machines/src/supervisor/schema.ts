import type { Answer, SupervisorAnalyzeOutput } from "@apptoria/core";

export {
  SupervisorAnalyzeOutputSchema,
  SupervisorAnalyzeWireSchema,
  SupervisorPlanOutputSchema,
} from "@apptoria/core";

/** One finished analysis round, as later rounds and the plan see it. */
export type AnalysisRound = {
  round: number;
  output: SupervisorAnalyzeOutput;
  answers?: Answer[];
  /** Question ids the requester left unanswered. */
  unanswered?: string[];
};
