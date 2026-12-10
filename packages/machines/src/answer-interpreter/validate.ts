import type { InternalQuestion } from "@apptoria/core";
import type { AnswerToInterpret } from "./prompt.js";
import type { AnswerInterpretationOutput } from "./schema.js";

function folded(text: string): string {
  return text.toLowerCase().replace(/\s+/g, " ").trim();
}

/**
 * Checks the interpretation (milestone 8 item 29): one entry per answer, option ids of the
 * question (at most one for a single choice), and an instruction copied from the answer.
 */
export function validateAnswerInterpretation(
  output: AnswerInterpretationOutput,
  input: {
    questions: Pick<InternalQuestion, "id" | "type" | "options">[];
    answers: AnswerToInterpret[];
  },
): string[] {
  const errors: string[] = [];
  const byId = new Map(input.questions.map((q) => [q.id, q]));
  const texts = new Map(input.answers.map((a) => [a.id, a.text]));
  const seen = new Set<string>();
  for (const entry of output.answers) {
    const text = texts.get(entry.id);
    const q = byId.get(entry.id);
    if (text === undefined || q === undefined) {
      errors.push(`${entry.id}: not one of the answers to read`);
      continue;
    }
    if (seen.has(entry.id)) errors.push(`${entry.id}: listed twice`);
    seen.add(entry.id);
    const ids = q.options.map((o) => o.id);
    for (const id of entry.option_ids) {
      if (!ids.includes(id)) errors.push(`${entry.id}: unknown option ${id}`);
    }
    if (q.type === "single" && entry.option_ids.length > 1) {
      errors.push(`${entry.id}: a single choice question takes at most one option`);
    }
    if (entry.instruction.trim() === "") {
      errors.push(`${entry.id}: the instruction is empty; copy the requester's words`);
    } else if (!folded(text).includes(folded(entry.instruction))) {
      errors.push(`${entry.id}: the instruction must be copied exactly from the answer`);
    }
  }
  for (const id of texts.keys()) {
    if (!seen.has(id)) errors.push(`${id}: missing; return one entry for every answer`);
  }
  return errors;
}
