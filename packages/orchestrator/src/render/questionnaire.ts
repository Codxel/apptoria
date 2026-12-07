import {
  type ClientQuestion,
  type ClientQuestionnaire,
  ClientQuestionnaireSchema,
  type InternalQuestionnaire,
} from "@apptoria/core";

const CLIENT_KEYS = [
  "id",
  "topic",
  "question",
  "why_it_matters",
  "type",
  "options",
  "suggestion",
  "free_text",
  "if_unanswered",
] as const satisfies readonly (keyof ClientQuestion)[];

/**
 * Client version of a questionnaire: only the `ClientQuestion` keys, parsed with the strict client
 * schema, so internal fields cannot slip through.
 */
export function toClientQuestionnaire(internal: InternalQuestionnaire): ClientQuestionnaire {
  return ClientQuestionnaireSchema.parse({
    schemaVersion: 1,
    audience: "client",
    taskId: internal.taskId,
    round: internal.round,
    language: internal.language,
    questions: internal.questions.map((q) =>
      Object.fromEntries(CLIENT_KEYS.map((k) => [k, q[k]]).filter(([, v]) => v !== undefined)),
    ),
    ...(internal.closingNote !== undefined ? { closingNote: internal.closingNote } : {}),
  });
}

/** Questionnaire as terminal text (internal: includes the internal reason). */
export function renderQuestionnaireText(internal: InternalQuestionnaire): string {
  const lines: string[] = [`Questions, round ${internal.round}`];
  if (internal.proposeClosing) {
    lines.push("Closing with the suggested assumptions is proposed.");
  }
  if (internal.closingNote) lines.push(internal.closingNote);
  for (const q of internal.questions) {
    lines.push("");
    lines.push(`${q.id} [${q.topic}] (${q.type}, impact ${q.impact})`);
    lines.push(q.question);
    lines.push(`  Why it matters: ${q.why_it_matters}`);
    lines.push(`  Internal reason: ${q.internal_reason}`);
    for (const o of q.options) {
      lines.push(`  ${o.id}) ${o.text}${q.suggestion.includes(o.id) ? " (suggested)" : ""}`);
    }
    lines.push(`  ${q.free_text.label}${q.free_text.hint ? ` (${q.free_text.hint})` : ""}`);
    lines.push(`  If unanswered: ${q.if_unanswered}`);
  }
  return `${lines.join("\n")}\n`;
}
