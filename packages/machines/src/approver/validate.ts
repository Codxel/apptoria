import type { ApproverOutput, Finding, Review, ScopeRuling } from "@apptoria/core";

const MUST_DECIDE = new Set(["critical", "high", "medium"]);
const BLOCKING = new Set(["critical", "high"]);

/** In-scope findings of the round: every finding the scope ruling did not move to the backlog. */
export function inScopeFindings(
  reviews: readonly Review[],
  ruling?: Pick<ScopeRuling, "rulings">,
): Finding[] {
  const outOfScope = new Set(
    (ruling?.rulings ?? []).filter((r) => r.ruling === "out_of_scope").map((r) => r.findingId),
  );
  return reviews.flatMap((r) => r.findings.filter((f) => !outOfScope.has(f.id)));
}

/**
 * Semantic checks on the approver's output (design 3.8). Enforces in code that the approver
 * decides from the findings, not from its own opinion:
 * 1. every finding id in `changes` and `waived` is an in-scope finding of this round;
 * 2. `approve` is invalid while any blocking finding exists;
 * 3. every in-scope critical, high, or medium finding is in exactly one of `changes` or
 *    `waived`, and critical and high cannot be waived;
 * 4. `changes` is non-empty if and only if the decision is `changes_requested`.
 */
export function validateVerdict(
  output: ApproverOutput,
  input: { reviews: readonly Review[]; ruling?: Pick<ScopeRuling, "rulings"> },
): string[] {
  const errors: string[] = [];
  const findings = inScopeFindings(input.reviews, input.ruling);
  const byId = new Map(findings.map((f) => [f.id, f]));

  for (const [list, entries] of [
    ["changes", output.changes],
    ["waived", output.waived],
  ] as const) {
    for (const entry of entries) {
      if (!byId.has(entry.findingId)) {
        errors.push(
          `${list} cites ${entry.findingId}, which is not an in-scope finding of this round`,
        );
      }
    }
  }

  const blocking = findings.filter((f) => BLOCKING.has(f.severity));
  if (output.decision === "approve" && blocking.length > 0) {
    errors.push(
      `approve is not allowed while blocking findings are open: ${blocking.map((f) => `${f.id} (${f.severity})`).join(", ")}`,
    );
  }

  const changed = output.changes.map((c) => c.findingId);
  const waived = output.waived.map((w) => w.findingId);
  for (const f of findings) {
    if (!MUST_DECIDE.has(f.severity)) continue;
    const inChanges = changed.filter((id) => id === f.id).length;
    const inWaived = waived.filter((id) => id === f.id).length;
    if (inChanges + inWaived === 0) {
      errors.push(`${f.id} (${f.severity}) must appear in changes or in waived`);
    } else if (inChanges + inWaived > 1) {
      errors.push(`${f.id} must appear exactly once across changes and waived`);
    }
    if (inWaived > 0 && BLOCKING.has(f.severity)) {
      errors.push(`${f.id} is ${f.severity} and cannot be waived`);
    }
  }

  if (output.decision === "changes_requested" && output.changes.length === 0) {
    errors.push("changes_requested needs at least one change");
  }
  if (output.decision === "approve" && output.changes.length > 0) {
    errors.push("approve must have an empty changes list");
  }
  return errors;
}
