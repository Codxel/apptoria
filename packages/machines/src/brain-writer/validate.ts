import {
  type BrainSnapshot,
  type Evidence,
  isCurrentDecision,
  type LearningInput,
  learningEvidenceRefs,
} from "@apptoria/core";
import type { BrainWriterEntry, BrainWriterOutput } from "./schema.js";

/** Entries of each kind the writer may propose for one task (design 8.5). */
export type BrainWriterLimits = {
  lessons: number;
  decisions: number;
  glossary: number;
  conventions: number;
};

/** What `validateBrainWriterOutput` checks the answer against. */
export type BrainWriterValidation = {
  input: LearningInput;
  limits: BrainWriterLimits;
  /** Every decision and lesson of both layers, for `supersedes`. */
  brain: Pick<BrainSnapshot, "decisions" | "lessons">;
  /** Model ids and provider names from the config. */
  internalTerms: readonly string[];
  /** Secret values of the environment. */
  secrets?: readonly string[];
};

const LIMIT_OF: Record<BrainWriterEntry["kind"], keyof BrainWriterLimits> = {
  decision: "decisions",
  lesson: "lessons",
  glossary_term: "glossary",
  convention: "conventions",
};

/** Bounds of `ProposedEntrySchema` (design 3.3). */
const MAX_TITLE = 100;
const MIN_TITLE = 3;
const MAX_TEXT = 1200;
const MAX_TAGS = 5;
const MAX_EVIDENCE = 6;
const TAG = /^[a-z0-9][a-z0-9-]*$/;
const BRAIN_PATH = /^brain\/[A-Za-z0-9._\-/]+\.md$/;

/** Evidence a decision may rest on: a person settled it, never a model's review alone. */
const DECISION_EVIDENCE: ReadonlySet<Evidence["kind"]> = new Set([
  "answer",
  "request",
  "spec",
  "operator_comment",
]);
const LESSON_EVIDENCE: ReadonlySet<Evidence["kind"]> = new Set(["failure", "review"]);

/** Well-known shapes of secret values (API keys, tokens, private keys). */
const SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

/**
 * A file system path outside the repository: a drive letter, a UNC share, a home folder, or a
 * system root. Repository paths (`src/app.ts`) and URL routes (`/api/users`) do not match.
 */
const ABSOLUTE_PATH =
  /(^|[\s"'`(=:])(?:[A-Za-z]:[\\/]|\\\\[A-Za-z0-9]|~[\\/]|\/(?:home|Users|root|tmp|var|etc|usr|opt|mnt|private|Volumes|srv|workspace)\/)/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function textProblems(
  label: string,
  text: string,
  v: Pick<BrainWriterValidation, "internalTerms" | "secrets">,
): string[] {
  const problems: string[] = [];
  const secrets = (v.secrets ?? []).filter((s) => s.length >= 8);
  if (secrets.some((s) => text.includes(s)) || SECRET_PATTERNS.some((p) => p.test(text))) {
    problems.push(`${label} holds what looks like a secret value; never record secrets`);
  }
  if (ABSOLUTE_PATH.test(text)) {
    problems.push(`${label} holds a file system path outside the repository; leave it out`);
  }
  for (const term of v.internalTerms) {
    if (term.trim() === "") continue;
    if (new RegExp(`(^|[^A-Za-z0-9])${escapeRegExp(term)}($|[^A-Za-z0-9])`, "i").test(text)) {
      problems.push(`${label} names "${term}"; do not name models or providers`);
    }
  }
  return problems;
}

function boundProblems(label: string, e: BrainWriterEntry): string[] {
  const problems: string[] = [];
  const title = e.title.trim();
  if (title.length < MIN_TITLE || title.length > MAX_TITLE) {
    problems.push(`${label}: the title must have ${MIN_TITLE} to ${MAX_TITLE} characters`);
  }
  if (e.tags.length > MAX_TAGS) problems.push(`${label}: at most ${MAX_TAGS} tags`);
  for (const tag of e.tags) {
    if (!TAG.test(tag)) {
      problems.push(`${label}: tag "${tag}" must be lowercase letters, digits, and dashes`);
    }
  }
  if (e.statement.trim() === "") problems.push(`${label}: the statement is empty`);
  for (const field of ["context", "statement", "consequences"] as const) {
    if (e[field].length > MAX_TEXT) {
      problems.push(`${label}: ${field} is longer than ${MAX_TEXT} characters`);
    }
  }
  if (e.appliesTo.length === 0) problems.push(`${label}: appliesTo needs at least one value`);
  if (e.evidence.length === 0 || e.evidence.length > MAX_EVIDENCE) {
    problems.push(`${label}: cite 1 to ${MAX_EVIDENCE} pieces of evidence`);
  }
  return problems;
}

function supersedesProblems(
  label: string,
  e: BrainWriterEntry,
  brain: BrainWriterValidation["brain"],
): string[] {
  const path = e.supersedes.trim();
  if (path === "") return [];
  if (!BRAIN_PATH.test(path)) return [`${label}: supersedes "${path}" is not a brain path`];
  if (e.kind === "decision") {
    const old = brain.decisions.find((d) => d.layer === e.scope && d.path === path);
    if (!old) {
      const other = brain.lessons.some((l) => l.layer === e.scope && l.path === path);
      return [
        other
          ? `${label}: supersedes ${path}, which is not a decision`
          : `${label}: supersedes ${path}, which is not a decision of the ${e.scope} layer`,
      ];
    }
    if (!isCurrentDecision(old.status)) {
      return [`${label}: supersedes ${path}, which is no longer active (${old.status})`];
    }
    return [];
  }
  if (e.kind === "lesson") {
    const old = brain.lessons.find((l) => l.layer === e.scope && l.path === path);
    if (!old) {
      const other = brain.decisions.some((d) => d.layer === e.scope && d.path === path);
      return [
        other
          ? `${label}: supersedes ${path}, which is not a lesson`
          : `${label}: supersedes ${path}, which is not a lesson of the ${e.scope} layer`,
      ];
    }
    if (!/^\s*active\s*$/i.test(old.status)) {
      return [`${label}: supersedes ${path}, which is no longer active (${old.status})`];
    }
    return [];
  }
  return [`${label}: a ${e.kind} cannot supersede an entry; leave supersedes empty`];
}

/**
 * Semantic checks of the brain writer's answer (milestone 5 design 6.4). An empty list means
 * valid; a rejected answer is retried once with these errors by `runMachine`.
 */
export function validateBrainWriterOutput(
  output: BrainWriterOutput,
  v: BrainWriterValidation,
): string[] {
  const problems: string[] = [];
  const counts: Record<keyof BrainWriterLimits, number> = {
    lessons: 0,
    decisions: 0,
    glossary: 0,
    conventions: 0,
  };
  for (const e of output.entries) counts[LIMIT_OF[e.kind]] += 1;
  for (const [key, count] of Object.entries(counts) as [keyof BrainWriterLimits, number][]) {
    if (count > v.limits[key]) {
      problems.push(`${count} ${key} proposed; at most ${v.limits[key]} per task`);
    }
  }

  const refs = learningEvidenceRefs(v.input);
  const titles = new Map<string, number>();
  output.entries.forEach((e, i) => {
    const label = `entry ${i + 1} (${e.kind})`;
    problems.push(...boundProblems(label, e));
    for (const ev of e.evidence) {
      const kind = refs.get(ev.ref);
      if (kind === undefined) {
        problems.push(`${label}: evidence ${ev.kind} "${ev.ref}" is not in the input`);
      } else if (kind !== ev.kind) {
        problems.push(`${label}: evidence "${ev.ref}" is of kind ${kind}, not ${ev.kind}`);
      }
    }
    if (e.kind === "decision" && !e.evidence.some((ev) => DECISION_EVIDENCE.has(ev.kind))) {
      problems.push(
        `${label}: a decision needs evidence of kind answer, request, spec, or operator_comment`,
      );
    }
    if (e.kind === "lesson" && !e.evidence.some((ev) => LESSON_EVIDENCE.has(ev.kind))) {
      problems.push(`${label}: a lesson needs evidence of kind failure or review`);
    }
    if (e.scope === "factory" && e.kind !== "lesson") {
      problems.push(`${label}: only a lesson may have scope factory`);
    }
    problems.push(...supersedesProblems(label, e, v.brain));
    for (const field of ["title", "context", "statement", "consequences"] as const) {
      problems.push(...textProblems(`${label} ${field}`, e[field], v));
    }
    problems.push(...textProblems(`${label} tags`, e.tags.join(" "), v));
    const key = e.title.trim().toLowerCase();
    const first = titles.get(key);
    if (first !== undefined) {
      problems.push(`${label}: the same title as entry ${first}`);
    } else {
      titles.set(key, i + 1);
    }
  });
  return problems;
}
