import type { BrainEntry, BrainLayer } from "@apptoria/core";

/** Points for each hit of a query token in the title or the tags. */
export const TITLE_TAG_POINTS = 3;
/** Body hits counted per query token. */
export const MAX_BODY_HITS = 5;
export const MAX_SNIPPET = 240;

export type SearchQuery = { query: string; tags?: string[]; layer?: BrainLayer; limit?: number };
export type SearchHit = {
  layer: BrainLayer;
  path: string;
  title: string;
  status?: string;
  tags: string[];
  snippet: string;
  score: number;
};

/** Lowercase word tokens (letters and digits of any script). */
export function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

function count(tokens: readonly string[], token: string): number {
  let n = 0;
  for (const t of tokens) if (t === token) n++;
  return n;
}

/** 3 points per token hit in the title or tags, 1 per hit in the body (at most 5 per token). */
export function scoreEntry(entry: BrainEntry, queryTokens: readonly string[]): number {
  const head = [...tokenize(entry.title), ...entry.tags.flatMap(tokenize)];
  const body = tokenize(entry.text);
  let score = 0;
  for (const token of queryTokens) {
    score += TITLE_TAG_POINTS * count(head, token);
    score += Math.min(count(body, token), MAX_BODY_HITS);
  }
  return score;
}

/** Up to 240 characters of the body around the first hit, or its start when no token hits. */
export function snippet(text: string, queryTokens: readonly string[]): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const lower = flat.toLowerCase();
  let first = -1;
  for (const token of queryTokens) {
    const at = lower.search(
      new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(token)}(?![\\p{L}\\p{N}])`, "u"),
    );
    if (at !== -1 && (first === -1 || at < first)) first = at;
  }
  if (flat.length <= MAX_SNIPPET) return flat;
  let start = Math.max(0, first - 60);
  const end = Math.min(flat.length, start + MAX_SNIPPET);
  start = Math.max(0, end - MAX_SNIPPET);
  let cut = flat.slice(start, end);
  if (start > 0) cut = `...${cut.slice(3)}`;
  if (end < flat.length) cut = `${cut.slice(0, -3)}...`;
  return cut;
}

function escapeRegExp(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasTags(entry: BrainEntry, tags: readonly string[]): boolean {
  const own = new Set(entry.tags.map((t) => t.toLowerCase()));
  return tags.every((t) => own.has(t.toLowerCase()));
}

/**
 * In-memory search over brain entries. `tags` requires every given tag. Only entries with a
 * positive score are results. Ties: project before factory, then by path.
 */
export function searchEntries(
  entries: readonly BrainEntry[],
  input: SearchQuery,
): { results: SearchHit[]; total: number } {
  const tokens = [...new Set(tokenize(input.query))];
  const limit = input.limit ?? 8;
  const hits: SearchHit[] = [];
  for (const entry of entries) {
    if (input.layer !== undefined && entry.layer !== input.layer) continue;
    if (input.tags !== undefined && !hasTags(entry, input.tags)) continue;
    const score = scoreEntry(entry, tokens);
    if (score <= 0) continue;
    hits.push({
      layer: entry.layer,
      path: entry.path,
      title: entry.title,
      ...(entry.status !== undefined ? { status: entry.status } : {}),
      tags: entry.tags,
      snippet: snippet(entry.text, tokens),
      score,
    });
  }
  hits.sort(
    (a, b) =>
      b.score - a.score ||
      (a.layer === b.layer ? 0 : a.layer === "project" ? -1 : 1) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );
  return { results: hits.slice(0, limit), total: hits.length };
}

function distance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0] as number;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j] as number;
      row[j] = Math.min(
        (row[j] as number) + 1,
        (row[j - 1] as number) + 1,
        prev + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      prev = cur;
    }
  }
  return row[b.length] as number;
}

/** The `n` known paths closest to `path` by edit distance, ties by path. */
export function closestPaths(path: string, known: readonly string[], n = 3): string[] {
  return [...new Set(known)]
    .map((p) => ({ p, d: distance(path, p) }))
    .sort((x, y) => x.d - y.d || (x.p < y.p ? -1 : x.p > y.p ? 1 : 0))
    .slice(0, n)
    .map((x) => x.p);
}
