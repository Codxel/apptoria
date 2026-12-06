import type { BrainDecision, BrainLayer, BrainSnapshot } from "@apptoria/core";

const LAYERS: BrainLayer[] = ["factory", "project"];
/** The factory security rules cannot be relaxed by a project entry (brain/security.md). */
const NEVER_OVERRIDDEN = "brain/security.md";
const MAX_DECISION_LINE = 240;

function oneLine(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

function decisionLine(d: BrainDecision): string {
  const summary = d.title ? `${d.title}: ${d.decision}` : d.decision;
  return `${d.layer} | ${d.path} | ${d.status} | ${d.tags.join(", ")} | ${oneLine(summary, MAX_DECISION_LINE)}`;
}

/**
 * Renders the `<brain>` block for system prompts (design section 6): for each layer the full
 * text of the core files, then one index line per decision, then the other entry paths.
 */
export function renderBrainContext(snapshot: BrainSnapshot): string {
  const projectCore = new Set(
    snapshot.core.filter((d) => d.layer === "project").map((d) => d.path),
  );
  const out: string[] = [
    "<brain>",
    "The brain is the long-term memory for this work, in two layers. The factory layer is readable in the first additional directory; the project layer is the brain/ folder of the working directory.",
    `Project entries override factory entries with the same subject, except the factory ${NEVER_OVERRIDDEN}, which always applies and cannot be relaxed.`,
    "Paths below are cited as brain/<name>. A factory path brain/<name> is the file <name> inside the first additional directory; a project path brain/<name> is brain/<name> in the working directory. Open an entry with Read before you rely on it.",
  ];
  for (const layer of LAYERS) {
    const core = snapshot.core.filter((d) => d.layer === layer);
    const decisions = snapshot.decisions.filter((d) => d.layer === layer);
    const others = snapshot.others.filter((d) => d.layer === layer);
    out.push("", `## Layer: ${layer}`);
    if (core.length === 0 && decisions.length === 0 && others.length === 0) {
      out.push("(empty)");
      continue;
    }
    for (const doc of core) {
      const overridden =
        layer === "factory" && doc.path !== NEVER_OVERRIDDEN && projectCore.has(doc.path)
          ? " (overridden by the project layer)"
          : "";
      out.push("", `### ${layer}: ${doc.path}${overridden}`, doc.text.trim());
    }
    if (decisions.length > 0) {
      out.push("", "### Decisions index (layer | path | status | tags | decision)");
      for (const d of decisions) out.push(decisionLine(d));
    }
    if (others.length > 0) {
      out.push("", "### Other entries (layer | path)");
      for (const o of others) out.push(`${o.layer} | ${o.path}`);
    }
  }
  out.push("</brain>");
  return out.join("\n");
}
