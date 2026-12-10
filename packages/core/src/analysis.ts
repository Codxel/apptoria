import { z } from "zod";

export const LanguageSchema = z.enum(["es", "en"]);
export type Language = z.infer<typeof LanguageSchema>;

export const ImpactSchema = z.enum(["low", "medium", "high"]);
export type Impact = z.infer<typeof ImpactSchema>;

export const AreaSchema = z.enum([
  "data_model",
  "auth",
  "payments",
  "infra",
  "api",
  "ui",
  "copy",
  "other",
]);
export type Area = z.infer<typeof AreaSchema>;

export const BrainLayerSchema = z.enum(["factory", "project"]);
export type BrainLayer = z.infer<typeof BrainLayerSchema>;

export const BRAIN_PATH_PATTERN = /^brain\/[A-Za-z0-9._\-/]+\.md$/;
const QuestionId = z.string().regex(/^Q\d+$/);

/** Where an analysis point was resolved. Exactly one per point (decision 0007). */
export const PointSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("user"),
    quote: z.string().min(1),
    answerTo: QuestionId.optional(),
  }),
  z.strictObject({
    kind: z.literal("brain"),
    layer: BrainLayerSchema,
    path: z.string().regex(BRAIN_PATH_PATTERN),
    excerpt: z.string().optional(),
  }),
  z.strictObject({ kind: z.literal("standard"), name: z.string().min(1) }),
  z.strictObject({ kind: z.literal("assumption"), questionId: QuestionId }),
  z.strictObject({ kind: z.literal("question"), questionId: QuestionId }),
]);
export type PointSource = z.infer<typeof PointSourceSchema>;

export const BrainContradictionSchema = z.strictObject({
  layer: BrainLayerSchema,
  path: z.string().regex(BRAIN_PATH_PATTERN),
  explanation: z.string().min(1),
});

/**
 * Whether a point's `areas` are areas the task changes (`touches`) or areas the point says the task
 * leaves alone (`excludes`, as in "no users and no payments"). Milestone 8 item 8.
 */
export const AreaEffectSchema = z.enum(["touches", "excludes"]);
export type AreaEffect = z.infer<typeof AreaEffectSchema>;

const analysisPointShape = {
  id: z.string().regex(/^P\d+$/),
  topic: z.string().min(1),
  /** Client-safe, in the task language. */
  statement: z.string().min(1),
  /** Client-safe, in the task language. Empty only for `question` points. */
  resolution: z.string(),
  source: PointSourceSchema,
  impact: ImpactSchema,
  areas: z.array(AreaSchema),
  contradictsBrain: BrainContradictionSchema.optional(),
  /** Internal only. */
  internalNote: z.string().optional(),
};

/** One analysis point as the model returns it (wire schema): `areaEffect` is required. */
export const AnalysisPointWireSchema = z.strictObject({
  ...analysisPointShape,
  areaEffect: AreaEffectSchema,
});

/** One stored analysis point. Records written before milestone 8 have no `areaEffect`. */
export const AnalysisPointSchema = z.strictObject({
  ...analysisPointShape,
  areaEffect: AreaEffectSchema.default("touches"),
});
export type AnalysisPoint = z.infer<typeof AnalysisPointSchema>;
