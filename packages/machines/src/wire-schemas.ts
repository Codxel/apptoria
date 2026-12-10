import { SupervisorRefreshOutputSchema } from "@apptoria/core";
import type { z } from "zod";
import { ApproverOutputSchema } from "./approver/schema.js";
import { BrainWriterOutputSchema } from "./brain-writer/schema.js";
import { BuilderOutputSchema } from "./builder/schema.js";
import { NormalizerOutputSchema } from "./normalizer/schema.js";
import { PreviewNoteOutputSchema } from "./preview-note/schema.js";
import { ReviewerOutputSchema } from "./reviewers/schema.js";
import { RiskClassifierOutputSchema } from "./risk/schema.js";
import { SupervisorAnalyzeWireSchema, SupervisorPlanOutputSchema } from "./supervisor/schema.js";
import { ScopeRulingOutputSchema } from "./supervisor/scope-schema.js";

/**
 * The single source of every schema sent to an engine (design 7.6). Every call builder takes its
 * `wireSchema` from this map and the engine tests iterate over it, so a schema cannot reach an
 * engine without being covered. Wire schemas are plain strict objects: no refinements, no
 * defaults, no transforms.
 */
export const WIRE_SCHEMAS = {
  normalizer: NormalizerOutputSchema,
  supervisorAnalyze: SupervisorAnalyzeWireSchema,
  supervisorPlan: SupervisorPlanOutputSchema,
  supervisorScope: ScopeRulingOutputSchema,
  /** The editable parts of the plan at build start (milestone 8 item 12). */
  supervisorRefresh: SupervisorRefreshOutputSchema,
  builder: BuilderOutputSchema,
  reviewer: ReviewerOutputSchema,
  approver: ApproverOutputSchema,
  /** Strict `{ level, reasons }`. */
  riskClassifier: RiskClassifierOutputSchema,
  /** Proposed entries, covered subjects, and a summary (milestone 5 design 6.3). */
  brainWriter: BrainWriterOutputSchema,
  /** A summary, the steps to try, and the limitations (milestone 6 design 8.1). */
  previewNote: PreviewNoteOutputSchema,
} as const satisfies Record<string, z.ZodType>;

export type WireSchemaKey = keyof typeof WIRE_SCHEMAS;
