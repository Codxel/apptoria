/**
 * Leak filter for client-visible artifacts (decision 0009). Anything with audience `client` must
 * pass `assertClientSafe` before it is written. Matching is case-insensitive.
 */
export type Leak = { rule: string; match: string; index: number; excerpt: string };

export type LeakOptions = {
  /** Extra forbidden terms, for example the model IDs in the loaded factory config. */
  extraTerms?: string[];
  /** The requester's own text. Model names that appear in it are not leaks. */
  requesterText?: string;
};

const RULES: { rule: string; patterns: RegExp[] }[] = [
  {
    rule: "brain_path",
    patterns: [/\bbrain[/\\]/i, /\b(decisions|lessons)[/\\]\d{4}/i, /\b\d{4}-[a-z0-9-]+\.md\b/i],
  },
  { rule: "brain_word", patterns: [/\bbrain\b/i, /\bcerebro\b/i] },
  {
    rule: "source_label",
    patterns: [
      /\bsource\s*[:=]/i,
      /\b(source|kind|fuente)\s*[:=]\s*["']?(user|brain|standard|assumption|question)\b/i,
      /[[(](user|brain|standard|assumption|question)[\])]/i,
      /resolved with the brain/i,
      /factory standard/i,
      /you specified this/i,
      /assumption \(unanswered\)/i,
      /est[aá]ndar de la f[aá]brica/i,
    ],
  },
  {
    rule: "decision_id",
    patterns: [/\b(decision|decisi[oó]n|decisiones|decisions|adr)[\s#-]*\d{3,4}\b/i],
  },
  {
    rule: "machine_name",
    patterns: [
      /\b(product supervisor|supervisor de producto|supervisor agent|orchestrator|orquestador|normalizer|normalizador|risk classifier|clasificador de riesgo|brain writer|brain gate|approver agent|security reviewer|code reviewer|ux reviewer|ui reviewer)\b/i,
      /\b(securityReviewer|uxReviewer|uiReviewer|codeReviewer|riskClassifier|brainWriter|previewNote)\b/i,
    ],
  },
  {
    rule: "internal_path",
    patterns: [
      /\.apptoria\b/i,
      /\bAPPTORIA_[A-Z_]+/i,
      /\bruns[/\\]T-\d+/i,
      /\bfactory\.config\b/i,
      /\b(plan|questionnaire)\.internal\b/i,
    ],
  },
];

const MODEL_PATTERNS = [
  /\bclaude\b/i,
  /\banthropic\b/i,
  /\bclaude-[a-z0-9-]+/i,
  /\b(fable|opus|sonnet|haiku)\b/i,
  /\bagent sdk\b/i,
];

const INTERNAL_KEYS = new Set([
  "source",
  "internal_reason",
  "point_ids",
  "answered_by",
  "on_behalf_of",
  "internalNote",
  "contradictsBrain",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function excerpt(text: string, index: number, length: number): string {
  return text.slice(Math.max(0, index - 30), index + length + 30).replace(/\s+/g, " ");
}

function scan(text: string, rule: string, pattern: RegExp, leaks: Leak[]): void {
  const global = new RegExp(
    pattern.source,
    pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`,
  );
  for (const m of text.matchAll(global)) {
    const index = m.index ?? 0;
    leaks.push({ rule, match: m[0], index, excerpt: excerpt(text, index, m[0].length) });
  }
}

export function findLeaks(text: string, options: LeakOptions = {}): Leak[] {
  const leaks: Leak[] = [];
  for (const { rule, patterns } of RULES) {
    for (const pattern of patterns) scan(text, rule, pattern, leaks);
  }
  const requester = (options.requesterText ?? "").toLowerCase();
  const modelPatterns = [
    ...MODEL_PATTERNS,
    ...(options.extraTerms ?? []).filter(Boolean).map((t) => new RegExp(escapeRegExp(t), "i")),
  ];
  const modelLeaks: Leak[] = [];
  for (const pattern of modelPatterns) scan(text, "model_name", pattern, modelLeaks);
  for (const leak of modelLeaks) {
    const word = new RegExp(`(^|[^a-z0-9])${escapeRegExp(leak.match.toLowerCase())}($|[^a-z0-9])`);
    if (!word.test(requester)) leaks.push(leak);
  }
  return leaks;
}

function collect(
  value: unknown,
  path: string,
  out: { path: string; text: string }[],
  keys: string[],
): void {
  if (typeof value === "string") {
    out.push({ path, text: value });
  } else if (Array.isArray(value)) {
    for (const [i, v] of value.entries()) collect(v, `${path}[${i}]`, out, keys);
  } else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (INTERNAL_KEYS.has(k)) keys.push(`${path}.${k}`);
      collect(v, `${path}.${k}`, out, keys);
    }
  }
}

/** All leaks in a string or in every key and string value of an object. */
export function findLeaksIn(content: unknown, options: LeakOptions = {}): Leak[] {
  if (typeof content === "string") return findLeaks(content, options);
  const strings: { path: string; text: string }[] = [];
  const keys: string[] = [];
  collect(content, "$", strings, keys);
  const leaks: Leak[] = keys.map((k) => ({ rule: "internal_key", match: k, index: 0, excerpt: k }));
  for (const { path, text } of strings) {
    for (const leak of findLeaks(text, options))
      leaks.push({ ...leak, excerpt: `${path}: ${leak.excerpt}` });
  }
  return leaks;
}

export class LeakError extends Error {
  constructor(readonly leaks: Leak[]) {
    super(
      `Leak filter blocked client content: ${[...new Set(leaks.map((l) => l.rule))].join(", ")}`,
    );
    this.name = "LeakError";
  }
}

export function assertClientSafe(content: unknown, options: LeakOptions = {}): void {
  const leaks = findLeaksIn(content, options);
  if (leaks.length > 0) throw new LeakError(leaks);
}
