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
