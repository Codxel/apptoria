import { z } from "zod";
import { ImpactSchema, LanguageSchema } from "./analysis.js";

export const QuestionOptionSchema = z.strictObject({
  id: z.string().regex(/^[a-z]$/),
  text: z.string().min(1),
});

const clientQuestionShape = {
  id: z.string().regex(/^Q\d+$/),
  topic: z.string().min(1),
  question: z.string().min(1),
  why_it_matters: z.string().min(1),
  type: z.enum(["single", "multiple"]),
  options: z.array(QuestionOptionSchema).min(1),
  /** Recommended option IDs. Exactly one for `single`. */
  suggestion: z.array(z.string()).min(1),
  free_text: z.strictObject({ label: z.string().min(1), hint: z.string().optional() }),
  if_unanswered: z.string().min(1),
};

type QuestionLike = {
  type: "single" | "multiple";
  options: { id: string }[];
  suggestion: string[];
};

function questionIssues(q: QuestionLike): string[] {
  const issues: string[] = [];
  const ids = q.options.map((o) => o.id);
  if (new Set(ids).size !== ids.length) issues.push("option ids must be unique");
  if (q.suggestion.some((s) => !ids.includes(s))) issues.push("suggestion must use option ids");
  if (q.type === "single" && q.suggestion.length !== 1) {
    issues.push("a single choice question has exactly one suggestion");
  }
  return issues;
}

function refineQuestion(q: QuestionLike, ctx: z.RefinementCtx): void {
  for (const message of questionIssues(q)) ctx.addIssue({ code: "custom", message });
}

/** Plain object schemas, used to build the JSON Schema sent to the model. */
export const ClientQuestionWireSchema = z.strictObject(clientQuestionShape);
export const InternalQuestionWireSchema = z.strictObject({
  ...clientQuestionShape,
  /** What the factory knew and did not know. Internal only. */
  internal_reason: z.string().min(1),
  point_ids: z.array(z.string().regex(/^P\d+$/)).min(1),
  impact: ImpactSchema,
});

export const ClientQuestionSchema = ClientQuestionWireSchema.superRefine(refineQuestion);
export const InternalQuestionSchema = InternalQuestionWireSchema.superRefine(refineQuestion);
export type ClientQuestion = z.infer<typeof ClientQuestionSchema>;
export type InternalQuestion = z.infer<typeof InternalQuestionSchema>;

export const InternalQuestionnaireSchema = z.strictObject({
  schemaVersion: z.literal(1),
  audience: z.literal("internal"),
  taskId: z.string(),
  round: z.number().int().min(1),
  language: LanguageSchema,
  questions: z.array(InternalQuestionSchema),
  proposeClosing: z.boolean(),
  closingNote: z.string().optional(),
});
export type InternalQuestionnaire = z.infer<typeof InternalQuestionnaireSchema>;

export const ClientQuestionnaireSchema = z.strictObject({
  schemaVersion: z.literal(1),
  audience: z.literal("client"),
  taskId: z.string(),
  round: z.number().int().min(1),
  language: LanguageSchema,
  questions: z.array(ClientQuestionSchema),
  closingNote: z.string().optional(),
});
export type ClientQuestionnaire = z.infer<typeof ClientQuestionnaireSchema>;

export const AnswerSchema = z
  .strictObject({
    id: z.string().regex(/^Q\d+$/),
    selection: z.array(z.string()),
    free_text: z.string().optional(),
    answered_by: z.enum(["operator", "user"]),
    on_behalf_of: z.enum(["client"]).optional(),
  })
  .refine((a) => a.selection.length > 0 || (a.free_text ?? "").trim().length > 0, {
    message: "an answer needs a selection or free text",
  });
export type Answer = z.infer<typeof AnswerSchema>;

export const AnswersSchema = z.strictObject({
  schemaVersion: z.literal(1),
  audience: z.literal("internal"),
  taskId: z.string(),
  round: z.number().int().min(1),
  answers: z.array(AnswerSchema),
  unanswered: z.array(z.string()),
  submittedAt: z.iso.datetime(),
});
export type Answers = z.infer<typeof AnswersSchema>;

/** Checks answers against the questionnaire. Returns a list of problems (empty when valid). */
export function validateAnswers(
  questions: Pick<InternalQuestion, "id" | "type" | "options">[],
  answers: Answer[],
  unanswered: string[],
): string[] {
  const problems: string[] = [];
  const byId = new Map(questions.map((q) => [q.id, q]));
  const seen = new Set<string>();
  for (const answer of answers) {
    const q = byId.get(answer.id);
    if (!q) {
      problems.push(`${answer.id}: unknown question`);
      continue;
    }
    if (seen.has(answer.id)) problems.push(`${answer.id}: answered twice`);
    seen.add(answer.id);
    const optionIds = q.options.map((o) => o.id);
    for (const s of answer.selection) {
      if (!optionIds.includes(s)) problems.push(`${answer.id}: unknown option ${s}`);
    }
    if (q.type === "single" && answer.selection.length > 1) {
      problems.push(`${answer.id}: single choice takes one option`);
    }
  }
  for (const id of unanswered) {
    if (!byId.has(id)) problems.push(`${id}: unknown question`);
    if (seen.has(id)) problems.push(`${id}: both answered and unanswered`);
    seen.add(id);
  }
  for (const q of questions) {
    if (!seen.has(q.id)) problems.push(`${q.id}: neither answered nor left unanswered`);
  }
  return problems;
}
