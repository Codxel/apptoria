import type {
  AnalysisPoint,
  ApprovalReason,
  CostSummary,
  Spec,
  SupervisorAnalyzeOutput,
  Task,
} from "@apptoria/core";
import { bullets, cell } from "./md.js";

export const WARNING_SIGN = "⚠";

/** Reference text for the sources table (internal only). */
export function sourceReference(point: AnalysisPoint): string {
  const s = point.source;
  switch (s.kind) {
    case "user":
      return `You specified this: "${s.quote}"${s.answerTo ? ` (answer to ${s.answerTo})` : ""}`;
    case "brain":
      return `Resolved with the brain: ${s.layer}: ${s.path}`;
    case "standard":
      return `Factory standard: ${s.name}`;
    case "assumption":
      return `Assumption (unanswered): ${s.questionId}`;
    case "question":
      return `Open question: ${s.questionId}`;
  }
}

/** `00-analysis/plan.internal.md`: the plan with its sources table, for the Operator. */
export function renderPlanInternal(input: {
  task: Task;
  analysis: Pick<SupervisorAnalyzeOutput, "summary" | "points">;
  spec: Spec;
  planVersion: number;
  reasons: ApprovalReason[];
  cost?: Pick<CostSummary, "totalUsd" | "supervisorUsd" | "budgetUsd">;
}): string {
  const { task, analysis, spec } = input;
  const lines: string[] = [
    `# Plan v${input.planVersion} for ${task.id}: ${task.title}`,
    "",
    `Kind: ${task.kind}. Language: ${task.language}. Requested by: ${task.requestedBy}.`,
    "",
    `Summary: ${analysis.summary}`,
    "",
    "## Goal",
    spec.goal,
    "",
    "## Stack",
    `${spec.stack.name}. ${spec.stack.reason}`,
    "",
    "## Scope",
    ...bullets(spec.scope, "None."),
    "",
    "## Out of scope",
    ...bullets(spec.outOfScope, "None."),
    "",
    "## Acceptance criteria",
    ...spec.acceptanceCriteria.map(
      (c) =>
        `- ${c.id} (${c.checkedBy}${c.pointIds.length > 0 ? `; ${c.pointIds.join(", ")}` : ""}): ${c.text}`,
    ),
    "",
    "## Increments",
    ...spec.increments.map(
      (i) =>
        `- ${i.id} ${i.title} [${i.criteria.join(", ")}]${i.description ? `: ${i.description}` : ""}`,
    ),
    "",
    "## Affected files",
    ...bullets(spec.affectedFiles, "None listed."),
    "",
    "## Sources",
    "",
    "| Point | Topic | Statement | Resolution | Source | Reference | Impact |",
    "|---|---|---|---|---|---|---|",
    ...analysis.points.map((p) => {
      const id = p.source.kind === "assumption" ? `${WARNING_SIGN} ${p.id}` : p.id;
      return `| ${[id, p.topic, p.statement, p.resolution, p.source.kind, sourceReference(p), p.impact].map(cell).join(" | ")} |`;
    }),
  ];
  const contradictions = [
    ...spec.contradictsBrain.map((c) => `${c.layer}: ${c.path}: ${c.explanation}`),
    ...analysis.points
      .filter((p) => p.contradictsBrain)
      .map((p) => {
        const c = p.contradictsBrain as NonNullable<AnalysisPoint["contradictsBrain"]>;
        return `${p.id}: ${c.layer}: ${c.path}: ${c.explanation}`;
      }),
  ];
  if (contradictions.length > 0) {
    lines.push("", "## Contradicts the brain", ...bullets(contradictions, ""));
  }
  const notes = analysis.points.filter((p) => p.internalNote);
  if (notes.length > 0) {
    lines.push("", "## Internal notes", ...notes.map((p) => `- ${p.id}: ${p.internalNote}`));
  }
  lines.push(
    "",
    "## Approval",
    input.reasons.length > 0
      ? `Approval required: ${input.reasons.join(", ")}`
      : "No approval required: the plan is approved automatically.",
  );
  if (input.cost) {
    lines.push(
      "",
      "## Cost so far",
      `- Total: $${input.cost.totalUsd.toFixed(4)} of $${input.cost.budgetUsd.toFixed(2)}`,
      `- Supervisor: $${input.cost.supervisorUsd.toFixed(4)}`,
    );
  }
  return `${lines.join("\n")}\n`;
}
