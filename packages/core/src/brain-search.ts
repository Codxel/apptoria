import type { BrainLayer } from "./analysis.js";
import type { Machine } from "./config.js";
import type { BrainDecision, BrainEntry, BrainGuidanceLine, BrainLesson } from "./ports.js";

/**
 * Word search over brain entries (milestone 2; moved here from `brain-mcp` in milestone 5 design
 * 8.3 so the orchestrator and the machines can rank and select without the tool server).
 */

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

/** Status prefixes of entries that no longer apply (design 8.3). */
const INACTIVE_STATUS = /^\s*(superseded|retired|withdrawn)/i;

/** True when the status says the entry no longer applies: superseded, retired, or withdrawn. */
export function isInactiveStatus(status: string | undefined): boolean {
  return status !== undefined && INACTIVE_STATUS.test(status);
}

/**
 * 3 points per token hit in the title or tags, 1 per hit in the body (at most 5 per token). An
 * inactive entry scores a quarter, rounded down, and at least 1 when it matched (design 8.3).
 */
export function scoreEntry(
  entry: Pick<BrainEntry, "title" | "tags" | "text" | "status">,
  queryTokens: readonly string[],
): number {
  const head = [...tokenize(entry.title), ...entry.tags.flatMap(tokenize)];
  const body = tokenize(entry.text);
  let score = 0;
  for (const token of queryTokens) {
    score += TITLE_TAG_POINTS * count(head, token);
    score += Math.min(count(body, token), MAX_BODY_HITS);
  }
  if (score > 0 && isInactiveStatus(entry.status)) return Math.max(1, Math.floor(score / 4));
  return score;
}

function escapeRegExp(token: string): string {
  return token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function hasTags(entry: BrainEntry, tags: readonly string[]): boolean {
  const own = new Set(entry.tags.map((t) => t.toLowerCase()));
  return tags.every((t) => own.has(t.toLowerCase()));
}

const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const projectFirst = (a: BrainLayer, b: BrainLayer) => (a === b ? 0 : a === "project" ? -1 : 1);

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
    (a, b) => b.score - a.score || projectFirst(a.layer, b.layer) || byPath(a.path, b.path),
  );
  return { results: hits.slice(0, limit), total: hits.length };
}

/** Jaccard overlap of the word sets of two texts (design 6.4 duplicates). 0 when both are empty. */
export function wordOverlap(a: string, b: string): number {
  const x = new Set(tokenize(a));
  const y = new Set(tokenize(b));
  if (x.size === 0 && y.size === 0) return 0;
  let shared = 0;
  for (const t of x) if (y.has(t)) shared++;
  return shared / (x.size + y.size - shared);
}

/** Decisions that still bind later work: status `accepted` or `proposed`. */
export function isCurrentDecision(status: string): boolean {
  return /^\s*(accepted|proposed)\b/i.test(status);
}

/**
 * The decisions index of a prompt (design 8.1): only `accepted` and `proposed`, project layer
 * first, then the word score against `text`, then newest (highest number), then by path; cut at
 * `limit`. `omitted` counts the current decisions left out.
 */
export function rankDecisions(
  decisions: readonly BrainDecision[],
  input: { text: string; limit: number },
): { decisions: BrainDecision[]; omitted: number } {
  const tokens = [...new Set(tokenize(input.text))];
  const ranked = decisions
    .filter((d) => isCurrentDecision(d.status))
    .map((d) => ({
      d,
      score: scoreEntry(
        { title: d.title, tags: d.tags, text: d.decision, status: d.status },
        tokens,
      ),
    }))
    .sort(
      (a, b) =>
        projectFirst(a.d.layer, b.d.layer) ||
        b.score - a.score ||
        Number(b.d.id) - Number(a.d.id) ||
        byPath(a.d.path, b.d.path),
    )
    .map((x) => x.d);
  const limit = Math.max(0, input.limit);
  return { decisions: ranked.slice(0, limit), omitted: Math.max(0, ranked.length - limit) };
}

/** Who a lesson can be addressed to (`Applies to`). */
export const LESSON_AUDIENCES = ["all", "supervisor", "builder", "reviewers", "approver"] as const;
export type LessonAudience = (typeof LESSON_AUDIENCES)[number];

/**
 * The lesson audience of a machine, or undefined for machines that get no guidance (the
 * normalizer, the risk classifier, the brain writer, the preview note) (design 8.2).
 */
export function lessonAudienceOf(machine: Machine): Exclude<LessonAudience, "all"> | undefined {
  switch (machine) {
    case "supervisor":
    case "builder":
    case "approver":
      return machine;
    case "securityReviewer":
    case "uxReviewer":
    case "uiReviewer":
    case "codeReviewer":
      return "reviewers";
    default:
      return undefined;
  }
}

/** Longest guidance text of one line (design 8.2). */
export const MAX_GUIDANCE_LINE = 200;

/** First sentence of a text, on one line, cut at `max` characters. */
export function firstSentence(text: string, max = MAX_GUIDANCE_LINE): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const end = /[.!?](?=\s|$)/.exec(flat);
  const sentence = end ? flat.slice(0, end.index + 1) : flat;
  return sentence.length > max ? `${sentence.slice(0, max - 3)}...` : sentence;
}

/** How a guidance line is printed in the brain block; also what `maxChars` counts. */
export function renderGuidanceLine(line: BrainGuidanceLine): string {
  return `${line.layer} | ${line.path} | ${line.text}`;
}

/**
 * The guidance block for one machine and one task (design 8.2). Candidates: active lessons whose
 * `Applies to` holds the machine's group or `all`. Order: project layer first, then lessons whose
 * trigger had a record recently (`recentTriggers`), then the word score against `text`, then
 * newest. At most `limit` lines and `maxChars` characters in total.
 */
export function selectGuidance(
  lessons: readonly BrainLesson[],
  input: {
    machine: Machine;
    text: string;
    limit: number;
    maxChars: number;
    recentTriggers?: ReadonlySet<string> | readonly string[];
  },
): BrainGuidanceLine[] {
  const audience = lessonAudienceOf(input.machine);
  if (audience === undefined) return [];
  const recent = new Set(input.recentTriggers ?? []);
  const tokens = [...new Set(tokenize(input.text))];
  const ranked = lessons
    .filter((l) => /^\s*active\s*$/i.test(l.status))
    .filter((l) => l.appliesTo.includes("all") || l.appliesTo.includes(audience))
    .map((l) => ({
      l,
      recent: l.trigger !== undefined && recent.has(l.trigger) ? 1 : 0,
      score: scoreEntry({ title: l.title, tags: l.tags, text: l.guidance }, tokens),
    }))
    .sort(
      (a, b) =>
        projectFirst(a.l.layer, b.l.layer) ||
        b.recent - a.recent ||
        b.score - a.score ||
        byPath(b.l.date, a.l.date) ||
        byPath(a.l.path, b.l.path),
    );
  const out: BrainGuidanceLine[] = [];
  let chars = 0;
  for (const { l } of ranked) {
    if (out.length >= input.limit) break;
    const line: BrainGuidanceLine = {
      layer: l.layer,
      path: l.path,
      text: firstSentence(l.guidance),
    };
    const size = renderGuidanceLine(line).length + (out.length > 0 ? 1 : 0);
    if (chars + size > input.maxChars) continue;
    out.push(line);
    chars += size;
  }
  return out;
}
