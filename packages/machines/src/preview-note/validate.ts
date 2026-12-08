import { findLeaks, type LeakOptions, type Spec } from "@apptoria/core";
import type { PreviewNoteOutput } from "./schema.js";

type Increment = Spec["increments"][number];

export const MAX_NOTE_SUMMARY_CHARS = 400;
export const MAX_NOTE_TITLE_CHARS = 80;
export const MAX_NOTE_STEP_TEXT_CHARS = 300;
export const MAX_NOTE_LIMITATIONS = 6;
export const MAX_NOTE_LIMITATION_CHARS = 200;

const URL_PATTERN = /https?:\/\//i;
/** A path with a slash and a file extension, for example `src/app/page.tsx`. */
const PATH_PATTERN = /(?:^|[\s("'`])[\w.~-]*\/[\w./-]*\.[A-Za-z][A-Za-z0-9]{0,7}\b/;
/** A line that starts with a shell prompt: `$ `, `> `, `% `, or `PS C:\...>`. */
const PROMPT_PATTERN = /^\s*(?:[$>%]\s|PS\s+[A-Za-z]:\\[^>\n]*>|[A-Za-z]:\\[^>\n]*>)/m;

/**
 * Semantic checks on the `previewNote` output (milestone 6 design 8.2). A rejected answer is
 * retried once with these errors by `runMachine`.
 */
export function validatePreviewNote(
  output: PreviewNoteOutput,
  input: {
    increment: Pick<Increment, "criteria">;
    builtBefore: readonly Pick<Increment, "criteria">[];
    maxSteps: number;
    leakOptions?: LeakOptions;
  },
): string[] {
  const errors: string[] = [];
  const count = output.steps.length;
  if (count === 0) errors.push("steps must have at least one step");
  else if (count > input.maxSteps) {
    errors.push(`steps has ${count} entries; give at most ${input.maxSteps}`);
  }
  const tooLong = (where: string, text: string, max: number) => {
    if (text.length > max) {
      errors.push(`${where} has ${text.length} characters; keep it to ${max} or fewer`);
    }
  };
  tooLong("summary", output.summary, MAX_NOTE_SUMMARY_CHARS);
  if (output.limitations.length > MAX_NOTE_LIMITATIONS) {
    errors.push(
      `limitations has ${output.limitations.length} entries; give at most ${MAX_NOTE_LIMITATIONS}`,
    );
  }
  const allowed = new Set([
    ...input.increment.criteria,
    ...input.builtBefore.flatMap((i) => i.criteria),
  ]);
  const fields: { where: string; text: string }[] = [{ where: "summary", text: output.summary }];
  output.steps.forEach((step, i) => {
    tooLong(`steps[${i}].title`, step.title, MAX_NOTE_TITLE_CHARS);
    tooLong(`steps[${i}].action`, step.action, MAX_NOTE_STEP_TEXT_CHARS);
    tooLong(`steps[${i}].expected`, step.expected, MAX_NOTE_STEP_TEXT_CHARS);
    for (const id of step.criteria) {
      if (!allowed.has(id)) {
        errors.push(
          `steps[${i}].criteria names ${id}, which is not a criterion of this increment or of one built before`,
        );
      }
    }
    fields.push(
      { where: `steps[${i}].title`, text: step.title },
      { where: `steps[${i}].action`, text: step.action },
      { where: `steps[${i}].expected`, text: step.expected },
    );
  });
  output.limitations.forEach((text, i) => {
    tooLong(`limitations[${i}]`, text, MAX_NOTE_LIMITATION_CHARS);
    fields.push({ where: `limitations[${i}]`, text });
  });
  for (const { where, text } of fields) {
    if (URL_PATTERN.test(text)) errors.push(`${where} holds a URL; write no URL`);
    if (PATH_PATTERN.test(text)) errors.push(`${where} holds a file path; write no file name`);
    if (PROMPT_PATTERN.test(text)) errors.push(`${where} holds a command; write no command`);
    for (const leak of findLeaks(text, input.leakOptions ?? {})) {
      errors.push(
        `${where} is for the requester and must not contain internal details (rule ${leak.rule}, matched "${leak.match}")`,
      );
    }
  }
  return errors;
}
