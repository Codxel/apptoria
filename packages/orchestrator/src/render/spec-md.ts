import type { Spec } from "@apptoria/core";
import { bullets } from "./md.js";

/** `01-spec/output.md`: the spec as Markdown (internal). */
export function renderSpecMarkdown(spec: Spec): string {
  const lines: string[] = [
    `# Spec for ${spec.taskId}`,
    "",
    `Goal: ${spec.goal}`,
    "",
    `Stack: ${spec.stack.name}. ${spec.stack.reason}`,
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
        `- ${c.id} (${c.checkedBy}${c.pointIds.length > 0 ? `; points ${c.pointIds.join(", ")}` : ""}): ${c.text}`,
    ),
    "",
    "## Increments",
    ...spec.increments.map(
      (i) =>
        `- ${i.id} ${i.title} [${i.criteria.join(", ")}]${i.usable ? "" : " (not usable on its own)"}${i.description ? `: ${i.description}` : ""}`,
    ),
    "",
    "## Affected files",
    ...bullets(spec.affectedFiles, "None listed."),
    "",
    `Sensitive areas: ${spec.sensitiveAreas.length > 0 ? spec.sensitiveAreas.join(", ") : "none"}`,
  ];
  for (const d of spec.droppedSensitiveAreas ?? []) lines.push(`- ${d.note}`);
  if (spec.contradictsBrain.length > 0) {
    lines.push("", "## Contradicts the brain");
    for (const c of spec.contradictsBrain) lines.push(`- ${c.layer}: ${c.path}: ${c.explanation}`);
  }
  return `${lines.join("\n")}\n`;
}
