/**
 * Format limits with a margin (milestone 8 item 21): a model answer with a string or a list of
 * notes over its limit is trimmed to the limit and recorded, never rejected. Structural errors
 * (a missing field, an unknown enum, a bad id) still reject, in the schema and the validators.
 * Pure.
 */

/**
 * One limit. `path` names a field with dots; `[]` steps into every item of a list, for example
 * `steps[].title` or `reasons[]`. `maxChars` trims a string, `maxItems` cuts a list.
 */
export type FormatLimit = { path: string; maxChars?: number; maxItems?: number };

/** One field that was trimmed: its concrete path (`steps.2.title`), its length, and the limit. */
export type TrimmedField = { field: string; originalLength: number; limit: number };

const ELLIPSIS = "...";

/**
 * A string cut to at most `max` characters, at a word boundary when one is near the end, with
 * an ellipsis. Unchanged when it fits.
 */
export function trimText(text: string, max: number): string {
  if (text.length <= max) return text;
  if (max <= ELLIPSIS.length) return text.slice(0, max);
  const room = max - ELLIPSIS.length;
  const cut = text.slice(0, room);
  const space = cut.lastIndexOf(" ");
  const base = space >= room * 0.7 ? cut.slice(0, space) : cut;
  return `${base.trimEnd()}${ELLIPSIS}`;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

type Step = { key: string; each: boolean };

function parsePath(path: string): Step[] {
  return path.split(".").map((part) => {
    const each = part.endsWith("[]");
    return { key: each ? part.slice(0, -2) : part, each };
  });
}

function applyOne(
  holder: Record<string, unknown>,
  steps: Step[],
  limit: FormatLimit,
  where: string,
  trimmed: TrimmedField[],
): void {
  const [step, ...rest] = steps;
  if (!step) return;
  const value = holder[step.key];
  const here = where === "" ? step.key : `${where}.${step.key}`;
  if (step.each) {
    if (!Array.isArray(value)) return;
    if (rest.length === 0) {
      // `reasons[]`: the limit applies to every item.
      value.forEach((item, i) => {
        if (
          typeof item === "string" &&
          limit.maxChars !== undefined &&
          item.length > limit.maxChars
        ) {
          trimmed.push({
            field: `${here}.${i}`,
            originalLength: item.length,
            limit: limit.maxChars,
          });
          value[i] = trimText(item, limit.maxChars);
        }
      });
      return;
    }
    value.forEach((item, i) => {
      if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        applyOne(item as Record<string, unknown>, rest, limit, `${here}.${i}`, trimmed);
      }
    });
    return;
  }
  if (rest.length > 0) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      applyOne(value as Record<string, unknown>, rest, limit, here, trimmed);
    }
    return;
  }
  if (typeof value === "string" && limit.maxChars !== undefined && value.length > limit.maxChars) {
    trimmed.push({ field: here, originalLength: value.length, limit: limit.maxChars });
    holder[step.key] = trimText(value, limit.maxChars);
  } else if (
    Array.isArray(value) &&
    limit.maxItems !== undefined &&
    value.length > limit.maxItems
  ) {
    trimmed.push({ field: here, originalLength: value.length, limit: limit.maxItems });
    holder[step.key] = value.slice(0, limit.maxItems);
  }
}

/**
 * The answer with every limit applied, and the fields that were trimmed. The input is not
 * changed. Lists are cut before their items are trimmed, so a cut item is not reported twice.
 */
export function applyFormatLimits(
  value: unknown,
  limits: readonly FormatLimit[],
): { value: unknown; trimmed: TrimmedField[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value) || limits.length === 0) {
    return { value, trimmed: [] };
  }
  const copy = clone(value) as Record<string, unknown>;
  const trimmed: TrimmedField[] = [];
  const ordered = [
    ...limits.filter((l) => l.maxItems !== undefined),
    ...limits.filter((l) => l.maxItems === undefined),
  ];
  for (const limit of ordered) applyOne(copy, parsePath(limit.path), limit, "", trimmed);
  return { value: copy, trimmed };
}
