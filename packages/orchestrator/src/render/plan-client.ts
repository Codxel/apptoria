import type { Language, Spec, SupervisorAnalyzeOutput, Task } from "@apptoria/core";
import { clientLabels } from "./i18n.js";
import { bullets } from "./md.js";

/**
 * `00-analysis/plan.md`: the plan written as project decisions, for the client. No sources,
 * paths, point ids, costs, or model names; assumptions appear under their own heading.
 */
export function renderPlanClient(input: {
  task: Pick<Task, "title">;
  analysis: Pick<SupervisorAnalyzeOutput, "points">;
  spec: Spec;
  language: Language;
}): string {
  const l = clientLabels(input.language);
  const { spec, analysis } = input;
  const decisions = analysis.points
    .filter((p) => p.source.kind !== "assumption" && p.source.kind !== "question")
    .map((p) => `${p.statement}: ${p.resolution}`);
  const assumptions = analysis.points
    .filter((p) => p.source.kind === "assumption")
    .map((p) => `${p.statement}: ${p.resolution}`);
  const lines: string[] = [
    `# ${l.plan}: ${input.task.title}`,
    "",
    `## ${l.goal}`,
    spec.goal,
    "",
    `## ${l.scope}`,
    ...bullets(spec.scope, l.none),
    "",
    `## ${l.outOfScope}`,
    ...bullets(spec.outOfScope, l.none),
    "",
    `## ${l.decisions}`,
    ...bullets(decisions, l.none),
  ];
  if (assumptions.length > 0) {
    lines.push("", `## ${l.assumptions}`, l.assumptionsHint, "", ...bullets(assumptions, l.none));
  }
  lines.push(
    "",
    `## ${l.checks}`,
    ...bullets(
      spec.acceptanceCriteria.map((c) => c.text),
      l.none,
    ),
    "",
    `## ${l.steps}`,
    ...spec.increments.map(
      (inc, i) => `${i + 1}. ${inc.title}${inc.description ? `: ${inc.description}` : ""}`,
    ),
    "",
    `## ${l.technology}`,
    `${spec.stack.name}. ${spec.stack.reason}`,
  );
  return `${lines.join("\n")}\n`;
}
