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

/** One Operator instruction as the reviewers and the approver see it (milestone 8 item 3). */
export type OperatorDecisionView = { at: string; text: string };

/** The rule the reviewers and the approver get with the Operator decisions. */
export const OPERATOR_DECISIONS_RULE =
  "The Operator decisions below are final for this task. Do not raise or keep a finding that only disagrees with one. Raise a finding when the code does not do what a decision says, or for a security problem a decision does not mention.";

/**
 * The internal "Operator decisions" block (milestone 8 design item 3): every instruction recorded
 * for the task, oldest first, each with its date. Empty when there is none.
 */
export function operatorDecisionsBlock(decisions: readonly OperatorDecisionView[] | undefined) {
  if (!decisions || decisions.length === 0) return "";
  const lines = decisions.map((d) => {
    const date = /^\d{4}-\d{2}-\d{2}/.test(d.at) ? d.at.slice(0, 10) : d.at;
    return `- ${date}: ${d.text.trim()}`;
  });
  return `Operator decisions:\n${OPERATOR_DECISIONS_RULE}\n<operator_decisions>\n${lines.join("\n")}\n</operator_decisions>`;
}

/** The sentence that comes with the project map (milestone 8 item 19). */
export const PROJECT_MAP_RULE =
  "A map of the project, made by the factory from the tracked files at this commit. Use it to find files instead of listing folders.";

/** The project map block of a prompt, or nothing without a map. */
export function projectMapBlock(map: string | undefined): string[] {
  if (map === undefined || map.trim() === "") return [];
  return [`${PROJECT_MAP_RULE}\n<project_map>\n${map}\n</project_map>`];
}
