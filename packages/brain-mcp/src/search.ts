/**
 * The word search lives in `@apptoria/core` since milestone 5 (design 8.3), so the orchestrator
 * and the machines can rank and select entries; it is re-exported here unchanged.
 */
export {
  MAX_BODY_HITS,
  MAX_SNIPPET,
  type SearchHit,
  type SearchQuery,
  scoreEntry,
  searchEntries,
  snippet,
  TITLE_TAG_POINTS,
  tokenize,
} from "@apptoria/core";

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
