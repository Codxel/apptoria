import type { Language } from "@apptoria/core";

export const LANGUAGE_NAMES: Record<Language, string> = { es: "Spanish", en: "English" };

/** The `<rules>` block shared by every machine (design section 6). */
export const RULES_BLOCK = [
  "<rules>",
  "- Output only the structured result. Your final answer must match the output schema exactly; nothing outside it is read.",
  "- Before proposing a technology, pattern, or structure, check the brain. If you contradict an accepted decision, say so in the output instead of continuing as if it did not exist.",
  "- Never read secrets: .env files, credentials, keys, tokens, or production data. Attempts are blocked by the factory and recorded.",
  "- You cannot run the next step of the process, only solve this one.",
  "</rules>",
].join("\n");

/** Same rules without the brain line, for machines that get no brain context. */
export const RULES_BLOCK_NO_BRAIN = [
  "<rules>",
  "- Output only the structured result. Your final answer must match the output schema exactly; nothing outside it is read.",
  "- Never read secrets: .env files, credentials, keys, tokens, or production data.",
  "- You cannot run the next step of the process, only solve this one.",
  "</rules>",
].join("\n");

export function jsonBlock(tag: string, value: unknown): string {
  return `<${tag}>\n${JSON.stringify(value, null, 2)}\n</${tag}>`;
}

/** Replaces `{name}` placeholders. Values are inserted literally. */
export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, name: string) => values[name] ?? match);
}
