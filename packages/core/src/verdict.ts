import { z } from "zod";
import type { RunLog, TaskRef } from "./ports.js";
import {
  type Finding,
  type Review,
  type ReviewerKind,
  ReviewerKindSchema,
  type Severity,
  SeveritySchema,
} from "./review.js";

/** What the approver returns (wire schema): plain strict objects, no refinements, no defaults. */
export const ApproverOutputSchema = z.strictObject({
  decision: z.enum(["approve", "changes_requested"]),
  changes: z.array(z.strictObject({ findingId: z.string(), instruction: z.string().min(1) })),
  waived: z.array(z.strictObject({ findingId: z.string(), reason: z.string().min(1) })),
  reasoning: z.string().min(1),
});
export type ApproverOutput = z.infer<typeof ApproverOutputSchema>;

/** `05-approve/verdict-N.json`, written after consolidating the four reviews. */
export const VerdictSchema = z
  .object({
    schemaVersion: z.literal(1),
    taskId: z.string(),
    /** The round limit is config (`limits.maxApprovalRounds`), not schema. */
    round: z.number().int().min(1),
    headSha: z.string(),
    decision: z.enum(["approve", "changes_requested"]),
    /**
     * `operator`: a change request from `apptoria reject` (milestone 3 design 3.4). `factory`: the
     * round a merge-time sync opened (milestone 7 design 6.4).
     */
    decidedBy: z.enum(["approver", "rule", "operator", "factory"]),
    /**
     * Prioritized changes for the builder, highest priority first. An Operator change request
     * has one change per paragraph of the comments and no `findingId`.
     */
    changes: z.array(
      z.object({
        findingId: z.string().optional(),
        instruction: z.string().min(1),
      }),
    ),
    waived: z.array(z.object({ findingId: z.string(), reason: z.string() })).default([]),
    /** Ids of findings the scope ruling moved to the backlog. */
    outOfScope: z.array(z.string()).default([]),
    reasoning: z.string(),
  })
  .refine((v) => v.decision === "approve" || v.changes.length > 0, {
    message: "changes_requested needs at least one change",
    path: ["changes"],
  });
export type Verdict = z.infer<typeof VerdictSchema>;

/**
 * One finding the Operator accepted with `apptoria accept` (milestone 8 design item 4). The
 * reviewer, severity, file, title, and category are copied from the finding so that a later round
 * that raises the same finding again can be matched.
 */
export const OperatorAcceptedFindingSchema = z.object({
  findingId: z.string(),
  reason: z.string().min(1),
  acceptedAt: z.iso.datetime(),
  acceptedBy: z.string(),
  /** The review round the finding comes from. */
  round: z.number().int().min(1),
  headSha: z.string(),
  reviewer: ReviewerKindSchema.optional(),
  severity: SeveritySchema.optional(),
  title: z.string().optional(),
  file: z.string().optional(),
  category: z.string().optional(),
});
export type OperatorAcceptedFinding = z.infer<typeof OperatorAcceptedFindingSchema>;

/** `05-approve/operator-accepted.json`: every finding the Operator accepted, oldest first. */
export const OperatorAcceptedFileSchema = z.array(OperatorAcceptedFindingSchema);

/** Run-log path of the accepted-findings record. */
export const OPERATOR_ACCEPTED_PATH = "05-approve/operator-accepted.json";

/** The records of a raw `operator-accepted.json`; an unreadable file counts as none. */
export function parseOperatorAccepted(raw: unknown): OperatorAcceptedFinding[] {
  const parsed = OperatorAcceptedFileSchema.safeParse(raw);
  return parsed.success ? parsed.data : [];
}

/**
 * The findings the Operator accepted in a task (design items 4 and 14). The risk gate reads this
 * to tell an Operator acceptance from an approver waiver.
 */
export async function readOperatorAccepted(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
): Promise<OperatorAcceptedFinding[]> {
  return parseOperatorAccepted(
    await runLog.readJson(ref, OPERATOR_ACCEPTED_PATH).catch(() => undefined),
  );
}

/** True when the task has at least one finding accepted by the Operator (design item 13). */
export async function hasOperatorAcceptedFindings(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
): Promise<boolean> {
  return (await readOperatorAccepted(runLog, ref)).length > 0;
}

/** Why the Operator cannot accept a finding, or undefined when they can (design item 4). */
export function acceptRefusal(finding: { severity: Severity }, reviewer: ReviewerKind) {
  if (reviewer === "security" && finding.severity === "critical") {
    return "a critical security finding cannot be accepted; send the change back with apptoria reject --comments, or fix the code";
  }
  return undefined;
}

const fold = (text: string | undefined) => (text ?? "").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * The record that accepts a finding of `round`, if any: the same id in the round it was accepted
 * in, or in a later round a finding with the same reviewer and file and the same category or
 * title (design item 4: an accepted finding is closed for the rest of the task).
 */
export function acceptedRecordFor(
  finding: Pick<Finding, "id" | "title" | "file" | "category">,
  reviewer: ReviewerKind,
  round: number,
  records: readonly OperatorAcceptedFinding[],
): OperatorAcceptedFinding | undefined {
  const exact = records.find((r) => r.round === round && r.findingId === finding.id);
  if (exact) return exact;
  return records.find(
    (r) =>
      r.round < round &&
      r.reviewer === reviewer &&
      fold(r.file) === fold(finding.file) &&
      ((r.category !== undefined &&
        finding.category !== undefined &&
        fold(r.category) === fold(finding.category)) ||
        (r.title !== undefined && fold(r.title) === fold(finding.title))),
  );
}

/**
 * Ids of the findings of `round` the Operator accepted, with the record of each. Critical
 * security findings are never in it.
 */
export function acceptedInRound(
  reviews: readonly Pick<Review, "reviewer" | "findings">[],
  round: number,
  records: readonly OperatorAcceptedFinding[],
): Map<string, OperatorAcceptedFinding> {
  const out = new Map<string, OperatorAcceptedFinding>();
  if (records.length === 0) return out;
  for (const review of reviews) {
    for (const f of review.findings) {
      // A critical security finding is never closed by an acceptance, not even a matched one.
      if (acceptRefusal(f, review.reviewer) !== undefined) continue;
      const record = acceptedRecordFor(f, review.reviewer, round, records);
      if (record) out.set(f.id, record);
    }
  }
  return out;
}

/** The reasoning line a code decision adds when accepted findings settle a verdict. */
export function acceptedReasoning(ids: readonly string[]): string {
  return `Accepted by the Operator, so no change is requested for: ${ids.join(", ")}. Decided by rule.`;
}

/**
 * A verdict with the changes for accepted findings removed (design item 4). When no change is
 * left, the decision becomes `approve` with `decidedBy: "rule"` and the reason in the reasoning.
 * Returns the verdict itself when nothing was accepted.
 */
export function applyAcceptedToVerdict(
  verdict: Verdict,
  accepted: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): Verdict {
  if (verdict.decision !== "changes_requested") return verdict;
  const removed = verdict.changes
    .filter((c) => c.findingId !== undefined && accepted.has(c.findingId))
    .map((c) => c.findingId as string);
  if (removed.length === 0) return verdict;
  const changes = verdict.changes.filter(
    (c) => c.findingId === undefined || !accepted.has(c.findingId),
  );
  const note = acceptedReasoning(removed);
  if (changes.length > 0) {
    return { ...verdict, changes, reasoning: `${verdict.reasoning}\n${note}` };
  }
  return {
    ...verdict,
    decision: "approve",
    decidedBy: "rule",
    changes: [],
    reasoning: `${verdict.reasoning}\n${note}`,
  };
}

/** True when every change of a `changes_requested` verdict cites a finding in `accepted`. */
export function everyChangeAccepted(
  verdict: Pick<Verdict, "decision" | "changes">,
  accepted: ReadonlySet<string> | ReadonlyMap<string, unknown>,
): boolean {
  return (
    verdict.decision === "changes_requested" &&
    verdict.changes.length > 0 &&
    verdict.changes.every((c) => c.findingId !== undefined && accepted.has(c.findingId))
  );
}
