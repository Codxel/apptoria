import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  type Answer,
  answersToInterpret,
  type InternalQuestion,
  type InternalQuestionnaire,
  InternalQuestionnaireSchema,
  RunStateSchema,
  readAnswerField,
  type TaskRecord,
} from "@apptoria/core";
import { RUN_PATHS, RUN_STATE_PATH } from "@apptoria/orchestrator";
import type { Composed } from "./compose.js";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import {
  continueAndReport,
  FOREGROUND_OPTION,
  parse,
  readUserFile,
  requireTaskId,
  setup,
  UsageError,
} from "./task-command.js";

const USAGE =
  "apptoria answer T-NNNN [--template <file.json> | --answers <file.json> [--no-run] [--foreground]]";

/** The one comment line of the template (milestone 8 item 29). */
export const HOW_TO_ANSWER =
  'For each question write in "answer" either the letter of an option (empty takes the recommended one) or your own answer in your own words; your words are binding.';

/** The parked task and its current questionnaire. Usage error when it is not awaiting answers. */
async function currentQuestionnaire(app: Composed, tenantId: string, id: string) {
  const record = await app.store.get(tenantId, id);
  if (!record) throw new UsageError(`Task ${id} not found`);
  if (record.state !== "awaiting_answers") {
    throw new UsageError(`${id} is not awaiting answers (state ${record.state})`);
  }
  const ref = { tenantId, taskId: id };
  const run = RunStateSchema.parse(await app.runLog.readJson(ref, RUN_STATE_PATH));
  const raw = await app.runLog.readJson(ref, RUN_PATHS.questionnaireInternal(run.round));
  if (raw === undefined) throw new UsageError(`${id} has no questionnaire for round ${run.round}`);
  return { record, questionnaire: InternalQuestionnaireSchema.parse(raw) };
}

/** A ready-to-edit answers file: one `answer` field per question, empty takes the recommended option. */
export function answersTemplate(questionnaire: InternalQuestionnaire) {
  return {
    round: questionnaire.round,
    how_to_answer: HOW_TO_ANSWER,
    answers: questionnaire.questions.map((q) => ({
      id: q.id,
      question: q.question,
      why_it_matters: q.why_it_matters,
      type: q.type,
      options: q.options.map((o) => `${o.id}. ${o.text}`),
      recommended: q.suggestion.join(", "),
      if_unanswered: q.if_unanswered,
      answer: "",
    })),
    unanswered: [] as string[],
  };
}

/** The questions as `answer T-NNNN` prints them with no file (milestone 8 item 30). */
export function questionsText(questionnaire: InternalQuestionnaire): string[] {
  const lines: string[] = [];
  for (const q of questionnaire.questions) {
    const kind = q.type === "multiple" ? " (one or more)" : "";
    lines.push(`${q.id}${kind}: ${q.question}`);
    lines.push(`  Why it matters: ${q.why_it_matters}`);
    for (const o of q.options) {
      const mark = q.suggestion.includes(o.id) ? "  (recommended)" : "";
      lines.push(`  ${o.id}. ${o.text}${mark}`);
    }
    lines.push(`  If unanswered: ${q.if_unanswered}`);
  }
  return lines;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads an answers file (design 8.7, milestone 8 item 29). Unknown keys are ignored, so a filled
 * template can be sent back as is. With the questions, an entry's `answer` field is read: option
 * letters, empty for the recommended option, or free text kept as written for the interpretation
 * step. An entry without `answer` is the older two-field form: `selection` plus `free_text`; free
 * text with no selection is read like a free text answer. An entry with no selection and blank
 * text counts as unanswered.
 */
export function parseAnswersFile(
  text: string,
  questions: Pick<InternalQuestion, "id" | "type" | "options" | "suggestion">[] = [],
): {
  round?: number;
  answers: Answer[];
  unanswered: string[];
} {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch (error) {
    throw new UsageError(`The answers file is not valid JSON: ${(error as Error).message}`);
  }
  if (!isRecord(doc) || !Array.isArray(doc.answers)) {
    throw new UsageError('The answers file needs an "answers" list');
  }
  if (doc.round !== undefined && !Number.isInteger(doc.round)) {
    throw new UsageError('"round" must be a whole number');
  }
  const unanswered: string[] = [];
  if (doc.unanswered !== undefined) {
    if (!Array.isArray(doc.unanswered) || doc.unanswered.some((u) => typeof u !== "string")) {
      throw new UsageError('"unanswered" must be a list of question ids');
    }
    unanswered.push(...(doc.unanswered as string[]));
  }
  const byId = new Map(questions.map((q) => [q.id, q]));
  const answers: Answer[] = [];
  doc.answers.forEach((entry, i) => {
    const where = `answers entry ${i + 1}`;
    if (!isRecord(entry) || typeof entry.id !== "string") {
      throw new UsageError(`${where} needs an "id" such as "Q1"`);
    }
    if (unanswered.includes(entry.id)) return;
    if (entry.answer !== undefined && entry.answer !== null) {
      if (typeof entry.answer !== "string") {
        throw new UsageError(`${where} (${entry.id}): "answer" must be text`);
      }
      const q = byId.get(entry.id);
      if (!q) throw new UsageError(`${where} (${entry.id}): unknown question`);
      const field = readAnswerField(entry.answer, q);
      answers.push(
        field.kind === "text"
          ? {
              id: entry.id,
              selection: [],
              free_text: field.text,
              answer: field.text,
              answered_by: "operator",
            }
          : {
              id: entry.id,
              selection: field.selection,
              answer: entry.answer.trim(),
              answered_by: "operator",
            },
      );
      return;
    }
    const selection = entry.selection ?? [];
    if (!Array.isArray(selection) || selection.some((s) => typeof s !== "string")) {
      throw new UsageError(`${where} (${entry.id}): "selection" must be a list of option ids`);
    }
    if (entry.free_text !== undefined && typeof entry.free_text !== "string") {
      throw new UsageError(`${where} (${entry.id}): "free_text" must be text`);
    }
    const freeText = (entry.free_text ?? "").trim();
    if (selection.length === 0 && !freeText) {
      unanswered.push(entry.id);
      return;
    }
    answers.push({
      id: entry.id,
      selection: selection as string[],
      ...(freeText ? { free_text: freeText } : {}),
      // Free text alone is a free text answer: the interpretation step maps it to options.
      ...(selection.length === 0 ? { answer: freeText } : {}),
      answered_by: "operator",
    });
  });
  return {
    ...(doc.round !== undefined ? { round: doc.round as number } : {}),
    answers,
    unanswered,
  };
}

/** `apptoria answer T-NNNN` (show the questions), `--template <file>`, or `--answers <file> [--no-run]`. */
export async function answerCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    template: { type: "string" },
    answers: { type: "string" },
    "no-run": { type: "boolean" },
    ...FOREGROUND_OPTION,
  });
  const id = requireTaskId(positionals, USAGE);
  const template = values.template as string | undefined;
  const answersPath = values.answers as string | undefined;
  if (template !== undefined && answersPath !== undefined) {
    throw new UsageError(`Give one of --template or --answers: ${USAGE}`);
  }
  const fileText = answersPath === undefined ? undefined : await readUserFile(answersPath);
  // Answers continue the run without prompting.
  const { env, app } = await setup(io, false);
  try {
    const { questionnaire } = await currentQuestionnaire(app, env.tenantId, id);
    const prefix = commandPrefix(io.env);
    if (template === undefined && answersPath === undefined) {
      // Milestone 8 item 30: show the questions and how to answer them.
      io.out(`${id}, round ${questionnaire.round}: ${questionnaire.questions.length} question(s).`);
      io.out("");
      for (const line of questionsText(questionnaire)) io.out(line);
      io.out("");
      io.out("To answer, write a file with one answer field per question, edit it, then send it:");
      io.out(`  ${prefix} answer ${id} --template answers.json`);
      io.out(`  ${prefix} answer ${id} --answers answers.json`);
      return 0;
    }
    if (template !== undefined) {
      const path = resolve(template);
      const body = `${JSON.stringify(answersTemplate(questionnaire), null, 2)}\n`;
      await writeFile(path, body, "utf8");
      io.out(
        `Wrote ${path}: ${questionnaire.questions.length} question(s), round ${questionnaire.round}, one "answer" field each.`,
      );
      io.out(
        `In "answer" write an option letter, leave it empty for the recommended option, or write your own words. List a question under "unanswered" to skip it. Then run: ${prefix} answer ${id} --answers ${template}`,
      );
      return 0;
    }
    const parsed = parseAnswersFile(fileText as string, questionnaire.questions);
    if (parsed.round !== undefined && parsed.round !== questionnaire.round) {
      throw new UsageError(
        `The answers file is for round ${parsed.round}, but ${id} is at round ${questionnaire.round}. Write a new template with: ${prefix} answer ${id} --template answers.json`,
      );
    }
    try {
      await app.orchestrator.submitAnswers(env.tenantId, id, parsed.answers, parsed.unanswered);
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    io.out(
      `Recorded ${parsed.answers.length} answer(s) and ${parsed.unanswered.length} unanswered for ${id}, round ${questionnaire.round}.`,
    );
    const free = answersToInterpret(parsed.answers).length;
    if (free > 0) {
      io.out(
        `${free} answer(s) in your own words: one small model call reads them before the next analysis; your words stay binding.`,
      );
    }
    if (values["no-run"]) {
      const after = (await app.store.get(env.tenantId, id)) as TaskRecord;
      io.out(`${id} is ${after.state}. Continue with: ${prefix} resume ${id}`);
      return 0;
    }
    return await continueAndReport(app, io, env.tenantId, id, {
      foreground: Boolean(values.foreground),
    });
  } finally {
    await app.close();
  }
}
