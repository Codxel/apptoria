import { findLeaks } from "./leak-filter.js";

/**
 * What `apptoria publish` delivers (decision 0020, amended 2026-12-07): the product and what it
 * needs to run, never the factory's internal elements. A delivery is one commit whose tree is the
 * default branch's tree minus the paths below; its history and messages hold nothing from the
 * factory.
 *
 * Top-level entries of a product repo that belong to the factory, compared without regard to
 * case. `brain/` is the product's memory for the factory: decisions, lessons, glossary,
 * `factory.json`. `.apptoria/` and `factory.db` are not here on purpose: they are refused, like
 * secret files, and never silently stripped.
 */
export const INTERNAL_DELIVERY_PATHS: readonly string[] = ["brain"];

/** True when a repo-relative path (`/` or `\` separators) is a factory-internal path. */
export function isInternalPath(path: string): boolean {
  const first = path.split(/[\\/]+/).filter(Boolean)[0];
  if (first === undefined) return false;
  const lower = first.toLowerCase();
  return INTERNAL_DELIVERY_PATHS.some((p) => p.toLowerCase() === lower);
}

/** The factory-internal paths among `paths`, in their order. */
export function internalPaths(paths: readonly string[]): string[] {
  return paths.filter(isInternalPath);
}

/** The paths that are delivered: `paths` minus the factory-internal ones. */
export function deliveredPaths(paths: readonly string[]): string[] {
  return paths.filter((p) => !isInternalPath(p));
}

/**
 * The internal paths grouped by their top-level entry as it is spelled in the tree, with a file
 * count each, sorted: `[{ entry: "brain", files: 9 }]`.
 */
export function internalEntries(paths: readonly string[]): { entry: string; files: number }[] {
  const counts = new Map<string, number>();
  for (const p of internalPaths(paths)) {
    const entry = p.split(/[\\/]+/).filter(Boolean)[0] as string;
    counts.set(entry, (counts.get(entry) ?? 0) + 1);
  }
  return [...counts.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([entry, files]) => ({ entry, files }));
}

/** The default delivery message: `Release YYYY-MM-DD` in local time. */
export function defaultDeliveryMessage(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `Release ${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

const DELIVERY_RULES: { rule: string; pattern: RegExp }[] = [
  { rule: "task_id", pattern: /\bT-\d{3,}\b/i },
  { rule: "factory_word", pattern: /\b(apptoria|factory|f[aá]brica)\b/i },
];

/**
 * Why a text cannot go on a delivered commit or tag, as rule names (empty when it can): the
 * client leak filter (decision 0009) with `extraTerms` (model ids and provider names of the
 * config), plus task ids and factory words.
 */
export function deliveryTextProblems(text: string, extraTerms: readonly string[] = []): string[] {
  const rules = new Set(findLeaks(text, { extraTerms: [...extraTerms] }).map((l) => l.rule));
  for (const { rule, pattern } of DELIVERY_RULES) if (pattern.test(text)) rules.add(rule);
  return [...rules];
}

// Milestone 8 package 4: no factory traces in the product.

/**
 * Trailer and footer lines an agent session adds to a commit message (milestone 8 item 24),
 * matched at the start of a line without regard to case. `Generated with` also matches inside a
 * line, after an emoji or a bullet.
 */
const TRACE_LINE_PATTERNS: readonly RegExp[] = [
  /^\s*co-authored-by\s*:/i,
  /^\s*claude-session\s*:/i,
  /generated with\b/i,
];

/** A task id in the shape the factory gives it, as a token. */
const TASK_ID_TOKEN = /\bT-\d{3,}\b/gi;

/** The message used when cleaning leaves nothing and the fallback is not clean either. */
export const NEUTRAL_COMMIT_MESSAGE = "Update the project";

/** Why one line of a commit message cannot stay (empty when it can). */
export function commitLineProblems(line: string, extraTerms: readonly string[] = []): string[] {
  const rules = TRACE_LINE_PATTERNS.some((p) => p.test(line)) ? ["trailer"] : [];
  return [...rules, ...deliveryTextProblems(line, extraTerms)];
}

/**
 * The subject without its task ids (`feat(T-0042): add login` -> `feat: add login`), or
 * undefined when what is left still breaks a rule or holds no word.
 */
function strippedSubject(subject: string, extraTerms: readonly string[]): string | undefined {
  const stripped = subject
    .replace(/\(\s*T-\d{3,}\s*\)/gi, "")
    .replace(TASK_ID_TOKEN, "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s+([:,.])/g, "$1")
    .replace(/^[\s:,.-]+/, "")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!/[a-z]{2,}/i.test(stripped)) return undefined;
  return commitLineProblems(stripped, extraTerms).length === 0 ? stripped : undefined;
}

/**
 * A commit message without factory traces (milestone 8 item 24): agent trailers, lines with a
 * task id, factory words, or what the client leak filter catches are removed. The subject keeps
 * its words when only task ids made it fail (`feat(T-0042): add login` becomes `feat: add login`).
 * A message left empty becomes `fallback` when it is clean, otherwise `NEUTRAL_COMMIT_MESSAGE`.
 * `changed` is false when the message was already clean (it is then returned unchanged). Pure.
 */
export function cleanCommitMessage(
  message: string,
  options: { fallback?: string; extraTerms?: readonly string[] } = {},
): { message: string; changed: boolean; removed: string[] } {
  const extra = options.extraTerms ?? [];
  const lines = message.replace(/\r\n/g, "\n").split("\n");
  const kept: string[] = [];
  const removed: string[] = [];
  let subjectSeen = false;
  for (const line of lines) {
    if (commitLineProblems(line, extra).length === 0) {
      if (line.trim() !== "") subjectSeen = true;
      kept.push(line);
      continue;
    }
    const subject = !subjectSeen && line.trim() !== "";
    subjectSeen = true;
    const stripped = subject ? strippedSubject(line, extra) : undefined;
    if (stripped !== undefined) kept.push(stripped);
    removed.push(line.trim());
  }
  if (removed.length === 0) return { message, changed: false, removed };
  // Blank lines collapse to one, and none are left at either end.
  const text = kept
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (text !== "") return { message: `${text}\n`, changed: true, removed };
  const fallback = options.fallback?.replace(/\s+/g, " ").trim() ?? "";
  const clean =
    fallback !== "" && commitLineProblems(fallback, extra).length === 0
      ? fallback
      : NEUTRAL_COMMIT_MESSAGE;
  return { message: `${clean}\n`, changed: true, removed };
}

/**
 * The rules for product files (milestone 8 item 26). Narrower than the message rules: the word
 * "factory" is common in code (factory functions), so only task ids and the factory's name count.
 */
export const PRODUCT_FILE_RULES: readonly { rule: string; pattern: RegExp }[] = [
  { rule: "task_id", pattern: /\bT-\d{3,}\b/i },
  { rule: "factory_name", pattern: /apptoria/i },
];

/** One added line of a unified patch: the new file's path, its line number there, and its text. */
export type AddedLine = { file: string; line: number; text: string };

/**
 * The added lines of a unified patch (`git diff` output), with their line numbers in the new
 * file. Deleted files, binary files, and the `+++` headers are not lines. Pure.
 */
export function addedLines(patch: string): AddedLine[] {
  const out: AddedLine[] = [];
  let file: string | undefined;
  let next = 0;
  let inHunk = false;
  for (const raw of patch.replace(/\r\n/g, "\n").split("\n")) {
    if (raw.startsWith("diff --git ")) {
      file = undefined;
      inHunk = false;
      continue;
    }
    if (!inHunk && raw.startsWith("+++ ")) {
      const target = raw.slice(4).replace(/\t.*$/, "");
      file = target === "/dev/null" ? undefined : target.replace(/^"?b\//, "").replace(/"$/, "");
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (hunk) {
      next = Number(hunk[1]);
      inHunk = true;
      continue;
    }
    if (!inHunk || file === undefined) continue;
    if (raw.startsWith("+")) {
      out.push({ file, line: next, text: raw.slice(1) });
      next += 1;
    } else if (raw.startsWith(" ")) {
      next += 1;
    } else if (!raw.startsWith("-") && !raw.startsWith("\\")) {
      inHunk = false;
    }
  }
  return out;
}

/** One trace in a product file: where it is, which rule, and the matched text. */
export type ProductTrace = { file: string; line: number; rule: string; match: string };

/**
 * Task ids and the factory's name in the added lines of a unit's patch (milestone 8 item 26),
 * in every file except the factory-internal paths (`brain/`). Pure.
 */
export function productFileTraces(patch: string): ProductTrace[] {
  const out: ProductTrace[] = [];
  for (const added of addedLines(patch)) {
    if (isInternalPath(added.file)) continue;
    for (const { rule, pattern } of PRODUCT_FILE_RULES) {
      const match = pattern.exec(added.text);
      if (match) out.push({ file: added.file, line: added.line, rule, match: match[0] });
    }
  }
  return out;
}

/** Most traces listed in one fix instruction; the rest are counted. */
export const MAX_LISTED_TRACES = 30;

/** The fix instruction for the builder (milestone 8 item 26): every trace, one per line. */
export function productTraceInstruction(traces: readonly ProductTrace[]): string {
  const listed = traces
    .slice(0, MAX_LISTED_TRACES)
    .map((t) => `- ${t.file}:${t.line}: "${t.match}"`);
  const more =
    traces.length > MAX_LISTED_TRACES
      ? [`- and ${traces.length - MAX_LISTED_TRACES} more of the same kind`]
      : [];
  return [
    `The change adds task ids or the name of the tool that builds it to product files (${traces.length} place(s)). Product files never name the task or the tool: rename the tests, reword the comments and docs, and remove these texts, then commit:`,
    ...listed,
    ...more,
  ].join("\n");
}
