import {
  assessBrainEntry,
  type BrainEntry,
  type BrainProposal,
  BrainProposalSchema,
  brainItemsOf,
  findDuplicate,
  formatAnswerQuote,
  glossaryHasTerm,
  type LearningInput,
  type ProposedEntry,
} from "@apptoria/core";
import type { BrainWriterOutput } from "@apptoria/machines";

/** The answer of one question as it is quoted: the chosen labels, then the free text. */
function answerText(q: LearningInput["questions"][number]): {
  answer: string;
  answeredBy: string;
} {
  if (q.answeredBy === undefined) {
    return { answer: q.assumption ?? "", answeredBy: "not answered, assumed" };
  }
  const parts = [...(q.selected.length > 0 ? [q.selected.join(", ")] : [])];
  if (q.freeText) parts.push(q.freeText);
  return { answer: parts.join("; "), answeredBy: q.answeredBy };
}

/** The verbatim question and answer of every `answer` evidence of an entry (design 6.4 step 1). */
export function answerQuotes(
  evidence: readonly { kind: string; ref: string }[],
  input: LearningInput,
): string[] {
  const quotes: string[] = [];
  for (const ev of evidence) {
    if (ev.kind !== "answer") continue;
    const q = input.questions.find((x) => x.ref === ev.ref);
    if (!q) continue;
    const quote = formatAnswerQuote({ question: q.text, ...answerText(q) });
    if (!quotes.includes(quote)) quotes.push(quote);
  }
  return quotes.slice(0, 6);
}

/**
 * The evidence lines of each lesson for its `## Evidence` section: the failure summary or the
 * finding title behind each piece of evidence.
 */
export function evidenceNotes(
  entries: readonly ProposedEntry[],
  input: LearningInput,
): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  const findings = new Map<string, string>();
  for (const r of input.reviews) {
    for (const c of r.changes) findings.set(c.ref, c.title);
    for (const w of r.waived) findings.set(w.ref, `${w.title} (waived)`);
  }
  for (const e of entries) {
    out[e.id] = e.evidence.map((ev) => {
      if (ev.kind === "failure") {
        return input.failures.find((f) => f.id === ev.ref)?.summary ?? `failure ${ev.ref}`;
      }
      if (ev.kind === "review") return findings.get(ev.ref) ?? `review ${ev.ref}`;
      return `${ev.kind} ${ev.ref}`;
    });
  }
  return out;
}

/**
 * Turns the writer's validated answer into `proposal.json` (design 6.4), in code: ids, layer,
 * quotes, trigger; duplicates against the brain at the default branch tip; the level of each
 * entry; and its status. Pure.
 */
export function buildProposal(input: {
  output: BrainWriterOutput;
  learning: LearningInput;
  /** Every entry of both layers at the default branch tip. */
  existing: readonly BrainEntry[];
  task: { id: string; tenantId: string; projectId: string };
  now: string;
}): BrainProposal {
  const items = brainItemsOf(input.existing);
  const glossary = (layer: string) =>
    input.existing.find((e) => e.layer === layer && e.path === "brain/glossary.md")?.text;
  const entries: ProposedEntry[] = input.output.entries.map((w, i) => {
    const layer = w.scope;
    const failure = w.evidence.find((ev) => ev.kind === "failure");
    const trigger = failure
      ? input.learning.failures.find((f) => f.id === failure.ref)?.signature
      : undefined;
    const supersedes = w.supersedes.trim() || undefined;
    const base = {
      id: `E${i + 1}`,
      layer,
      kind: w.kind,
      title: w.title.trim(),
      tags: w.tags,
      context: w.context,
      statement: w.statement,
      consequences: w.kind === "decision" ? w.consequences : "",
      appliesTo: w.appliesTo,
      evidence: w.evidence,
      quotes: answerQuotes(w.evidence, input.learning),
      ...(supersedes !== undefined ? { supersedes } : {}),
      ...(trigger !== undefined && w.kind === "lesson" ? { trigger } : {}),
    };
    const assessed = assessBrainEntry(base);
    const dup = findDuplicate(base, items, supersedes);
    const glossaryText = w.kind === "glossary_term" ? glossary(layer) : undefined;
    const termDefined = glossaryText !== undefined && glossaryHasTerm(glossaryText, base.title);
    const duplicateNote = dup
      ? `repeats ${dup.path}`
      : termDefined
        ? "the term is already defined in brain/glossary.md"
        : undefined;
    return {
      ...base,
      level: assessed.level,
      levelReason: assessed.reason,
      status:
        duplicateNote !== undefined
          ? "duplicate"
          : assessed.level === "auto"
            ? "pending_apply"
            : "pending_approval",
      ...(duplicateNote !== undefined ? { statusNote: duplicateNote } : {}),
    } satisfies ProposedEntry;
  });
  return BrainProposalSchema.parse({
    schemaVersion: 1,
    taskId: input.task.id,
    tenantId: input.task.tenantId,
    projectId: input.task.projectId,
    createdAt: input.now,
    summary: input.output.summary,
    entries,
  });
}
