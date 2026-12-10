import { z } from "zod";
import { ImpactSchema, LanguageSchema } from "./analysis.js";

/** Longest text of one answer field (milestone 8 item 29). */
export const MAX_ANSWER_CHARS = 4000;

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
  no_work_options?: string[] | undefined;
};

function questionIssues(q: QuestionLike): string[] {
  const issues: string[] = [];
  const ids = q.options.map((o) => o.id);
  if (new Set(ids).size !== ids.length) issues.push("option ids must be unique");
  if (q.suggestion.some((s) => !ids.includes(s))) issues.push("suggestion must use option ids");
  if ((q.no_work_options ?? []).some((s) => !ids.includes(s))) {
    issues.push("no_work_options must use option ids");
  }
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
  /**
   * Internal: the ids of options that mean nothing is to be built (for example "nothing more,
   * it already works"). When the requester picks only such options, the task closes with
   * nothing to change, with no further model call. Absent when no option means that.
   */
  no_work_options: z.array(z.string().regex(/^[a-z]$/)).optional(),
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
    /**
     * The one answer field as written (milestone 8 item 29). Present for answers given in the one
     * field format; `free_text` then holds the same text when it is not a letter.
     */
    answer: z.string().max(MAX_ANSWER_CHARS).optional(),
    /**
     * The requester's own words that bind, from the interpretation of a free text answer. The
     * free text wins over the option text when they conflict.
     */
    instruction: z.string().max(MAX_ANSWER_CHARS).optional(),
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
  /**
   * The interpretation of the free text answers (milestone 8 item 29): `pending` until the one
   * small model call ran, then `done` or `failed` (the Supervisor then reads the text as written).
   * Absent when no answer is free text.
   */
  interpretation: z.enum(["pending", "done", "failed"]).optional(),
});
export type Answers = z.infer<typeof AnswersSchema>;

/**
 * What one answer field says (milestone 8 item 29): option letters (one letter, case-insensitive,
 * with an optional dot or parenthesis; a `multiple` question also takes several, separated by
 * commas or spaces), empty for the recommended option, or free text.
 */
export type AnswerField =
  | { kind: "options"; selection: string[] }
  | { kind: "recommended"; selection: string[] }
  | { kind: "text"; text: string };

const LETTER = /^\(?([a-z])[.)]?$/i;

export function readAnswerField(
  raw: string,
  q: Pick<InternalQuestion, "type" | "options" | "suggestion">,
): AnswerField {
  const text = raw.trim();
  if (text === "") return { kind: "recommended", selection: [...q.suggestion] };
  const ids = q.options.map((o) => o.id);
  const words = q.type === "multiple" ? text.split(/[\s,]+/).filter(Boolean) : [text];
  const letters = words.map((w) => LETTER.exec(w)?.[1]?.toLowerCase());
  if (letters.every((l): l is string => l !== undefined && ids.includes(l))) {
    return { kind: "options", selection: [...new Set(letters)] };
  }
  return { kind: "text", text };
}

/** The answers whose free text still needs the interpretation call. */
export function answersToInterpret(answers: Answer[]): Answer[] {
  return answers.filter(
    (a) =>
      a.answer !== undefined &&
      a.instruction === undefined &&
      a.free_text !== undefined &&
      a.free_text.trim() !== "",
  );
}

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

/**
 * Whether the answers say that nothing is to be built (repeat trial of milestone 8): an answer
 * that selects only options its question lists in `no_work_options`, with no free text and no
 * instruction of its own (free text goes to the Supervisor, which decides). Returns the first
 * such answer with the texts of the options chosen, or undefined.
 */
export function noWorkAnswer(
  questions: Pick<InternalQuestion, "id" | "question" | "options" | "no_work_options">[],
  answers: Pick<Answer, "id" | "selection" | "free_text" | "instruction">[],
): { questionId: string; question: string; options: string[] } | undefined {
  const byId = new Map(questions.map((q) => [q.id, q]));
  for (const answer of answers) {
    const q = byId.get(answer.id);
    const noWork = new Set(q?.no_work_options ?? []);
    if (!q || noWork.size === 0 || answer.selection.length === 0) continue;
    if ((answer.free_text ?? "").trim() !== "" || (answer.instruction ?? "").trim() !== "") {
      continue;
    }
    if (!answer.selection.every((s) => noWork.has(s))) continue;
    const options = answer.selection.map((s) => q.options.find((o) => o.id === s)?.text ?? s);
    return { questionId: q.id, question: q.question, options };
  }
  return undefined;
}
