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

export type BrainContextOptions = {
  /** Core files to inline, by name (`security.md`). Default: all. The rest are listed by path. */
  coreFiles?: readonly string[];
  /**
   * `true`: the agent has the brain tools; point it at `brain_search` and `brain_read` instead of
   * Read. `false` (default): it reads entries with Read. `"none"`: it has no tool at all and only
   * the inlined text is available (the risk classifier).
   */
  tools?: boolean | "none";
};

const FILE_HEADER = [
  "The brain is the long-term memory for this work, in two layers. The factory layer is readable in the first additional directory; the project layer is the brain/ folder of the working directory.",
  `Project entries override factory entries with the same subject, except the factory ${NEVER_OVERRIDDEN}, which always applies and cannot be relaxed.`,
  "Paths below are cited as brain/<name>. A factory path brain/<name> is the file <name> inside the first additional directory; a project path brain/<name> is brain/<name> in the working directory. Open an entry with Read before you rely on it.",
];

const TOOLS_HEADER = [
  "The brain is the long-term memory for this work, in two layers: factory and project.",
  `Project entries override factory entries with the same subject, except the factory ${NEVER_OVERRIDDEN}, which always applies and cannot be relaxed.`,
  'Paths below are cited as brain/<name> with their layer. Search the brain with brain_search and open an entry with brain_read (pass layer "factory" or "project" when both layers have the path) before you rely on it.',
];

const NO_TOOLS_HEADER = [
  "The brain is the long-term memory for this work, in two layers: factory and project.",
  `Project entries override factory entries with the same subject, except the factory ${NEVER_OVERRIDDEN}, which always applies and cannot be relaxed.`,
  "You cannot open entries. Rely only on the text inlined below; the other paths are listed for reference.",
];

function header(tools: BrainContextOptions["tools"]): string[] {
  if (tools === "none") return NO_TOOLS_HEADER;
  return tools ? TOOLS_HEADER : FILE_HEADER;
}

/**
 * Renders the `<brain>` block for system prompts (design section 6): for each layer the full
 * text of the core files, then one index line per decision, then the other entry paths.
 */
export function renderBrainContext(snapshot: BrainSnapshot, options?: BrainContextOptions): string {
  const projectCore = new Set(
    snapshot.core.filter((d) => d.layer === "project").map((d) => d.path),
  );
  const inline = (path: string) =>
    options?.coreFiles === undefined || options.coreFiles.some((name) => path === `brain/${name}`);
  const out: string[] = ["<brain>", ...header(options?.tools)];
  for (const layer of LAYERS) {
    const layerCore = snapshot.core.filter((d) => d.layer === layer);
    const core = layerCore.filter((d) => inline(d.path));
    const decisions = snapshot.decisions.filter((d) => d.layer === layer);
    const others = [
      ...layerCore.filter((d) => !inline(d.path)).map((d) => ({ layer: d.layer, path: d.path })),
      ...snapshot.others.filter((d) => d.layer === layer),
    ];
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
