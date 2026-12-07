import {
  type BrainDecision,
  type BrainLayer,
  type BrainSnapshot,
  renderGuidanceLine,
} from "@apptoria/core";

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

/** The heading of the guidance block (milestone 5 design 8.1). */
export const GUIDANCE_HEADER =
  "### Guidance from earlier work on this product (follow it; open the entry with brain_read for the details)";
const GUIDANCE_HEADER_FILES =
  "### Guidance from earlier work on this product (follow it; open the entry with Read for the details)";

/** The lines after the layers: what was left out, the lessons, and the guidance (design 8.1). */
function tail(snapshot: BrainSnapshot, tools: BrainContextOptions["tools"]): string[] {
  const out: string[] = [];
  const moreDecisions = snapshot.omitted?.decisions ?? 0;
  const moreOthers = snapshot.omitted?.others ?? 0;
  const lessons = snapshot.lessons?.length ?? 0;
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
  const them = (n: number) => (n === 1 ? "it" : "them");
  if (tools === "none") {
    if (moreDecisions > 0) {
      out.push(`${plural(moreDecisions, "more decision is", "more decisions are")} not listed.`);
    }
  } else if (tools) {
    if (moreDecisions > 0) {
      out.push(
        `${plural(moreDecisions, "more decision", "more decisions")}: find ${them(moreDecisions)} with brain_search`,
      );
    }
    if (moreOthers > 0) {
      out.push(
        `${plural(moreOthers, "more entry", "more entries")}: find ${them(moreOthers)} with brain_search`,
      );
    }
    if (lessons > 0) {
      out.push(
        `${plural(lessons, "lesson", "lessons")}: find ${them(lessons)} with brain_search (tag or words)`,
      );
    }
  } else {
    if (moreDecisions > 0) {
      out.push(
        `${plural(moreDecisions, "more decision", "more decisions")}: find ${them(moreDecisions)} under brain/decisions/ with Glob and Read`,
      );
    }
    if (moreOthers > 0) {
      out.push(
        `${plural(moreOthers, "more entry", "more entries")}: find ${them(moreOthers)} with Glob and Read`,
      );
    }
    if (lessons > 0) {
      out.push(
        `${plural(lessons, "lesson", "lessons")}: find ${them(lessons)} under brain/lessons/ with Glob and Read`,
      );
    }
  }
  const guidance = snapshot.guidance ?? [];
  if (guidance.length > 0 && tools !== "none") {
    if (out.length > 0) out.push("");
    out.push(tools ? GUIDANCE_HEADER : GUIDANCE_HEADER_FILES);
    for (const line of guidance) out.push(`- ${renderGuidanceLine(line)}`);
  }
  return out;
}

/**
 * Renders the `<brain>` block for system prompts (design section 6): for each layer the full
 * text of the core files, then one index line per decision, then the other entry paths. After the
 * layers (milestone 5 design 8.1): how many decisions and other entries were left out, how many
 * lessons there are (never one line per lesson), and the guidance block chosen for the machine.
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
  const after = tail(snapshot, options?.tools);
  if (after.length > 0) out.push("", ...after);
  out.push("</brain>");
  return out.join("\n");
}
