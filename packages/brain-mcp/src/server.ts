import {
  type AgentToolResult,
  type AgentToolServer,
  type BrainEntry,
  type BrainLayer,
  type BrainReader,
  type BrainRoots,
  mcpToolName,
} from "@apptoria/core";
import { z } from "zod";
import { brainPathProblem } from "./paths.js";
import { closestPaths, searchEntries } from "./search.js";

export const BRAIN_SERVER_NAME = "brain";
/** Full names of the brain tools, as engines and the guard see them. */
export const BRAIN_TOOL_NAMES: readonly string[] = Object.freeze([
  mcpToolName(BRAIN_SERVER_NAME, "brain_search"),
  mcpToolName(BRAIN_SERVER_NAME, "brain_read"),
]);
/** Text longer than this is cut by `brain_read`. */
export const MAX_READ_CHARS = 60_000;
/** The factory security rules always apply; a project entry adds to them. */
const SECURITY_PATH = "brain/security.md";

const LayerSchema = z.enum(["factory", "project"]);

export const BRAIN_SEARCH_SHAPE = {
  query: z.string().min(1).max(200).describe("Words to look for in titles, tags, and text."),
  tags: z
    .array(z.string())
    .max(8)
    .optional()
    .describe("Only entries that carry every one of these tags."),
  layer: LayerSchema.optional().describe("Only this layer."),
  limit: z.number().int().min(1).max(20).optional().describe("Most results to return (default 8)."),
};

export const BRAIN_READ_SHAPE = {
  path: z.string().min(1).max(300).describe("Entry path as cited, for example brain/security.md."),
  layer: LayerSchema.optional().describe("Which layer to read; by default the project entry wins."),
};

function error(text: string): AgentToolResult {
  return { text, isError: true };
}

function cap(text: string): string {
  if (text.length <= MAX_READ_CHARS) return text;
  return `${text.slice(0, MAX_READ_CHARS)}\n\n[Cut at ${MAX_READ_CHARS} characters of ${text.length}.]`;
}

function block(entry: BrainEntry): string {
  return [`layer: ${entry.layer}`, `path: ${entry.path}`, "", cap(entry.text)].join("\n");
}

function invalidInput(issues: z.ZodError["issues"]): AgentToolResult {
  const lines = issues.map((i) => `${i.path.map(String).join(".") || "(input)"}: ${i.message}`);
  return error(`Invalid input: ${lines.join("; ")}`);
}

function read(entries: BrainEntry[], path: string, layer: BrainLayer | undefined): AgentToolResult {
  const problem = brainPathProblem(path);
  if (problem !== undefined) return error(problem);
  const factory = entries.find((e) => e.layer === "factory" && e.path === path);
  const project = entries.find((e) => e.layer === "project" && e.path === path);
  const chosen = layer === "factory" ? factory : layer === "project" ? project : undefined;
  if (layer !== undefined) {
    if (chosen !== undefined) return { text: block(chosen) };
  } else if (path === SECURITY_PATH && factory !== undefined && project !== undefined) {
    return {
      text: [
        "The factory security rules always apply and cannot be relaxed by the project entry.",
        "",
        block(factory),
        "",
        block(project),
      ].join("\n"),
    };
  } else {
    const found = project ?? factory;
    if (found !== undefined) {
      const other = found === project ? factory : undefined;
      const note =
        other !== undefined
          ? `\n\nThe factory layer also has ${path}; read it with layer "factory".`
          : "";
      return { text: `${block(found)}${note}` };
    }
  }
  const where = layer !== undefined ? ` in the ${layer} layer` : "";
  const near = closestPaths(
    path,
    entries.filter((e) => layer === undefined || e.layer === layer).map((e) => e.path),
  );
  const hint = near.length > 0 ? ` Closest paths: ${near.join(", ")}.` : "";
  return error(`No brain entry ${path}${where}.${hint}`);
}

/**
 * Read-only brain tools over a `BrainReader`. Entries are read at call time, so the project
 * layer reflects the worktree as it is when the agent asks. With `searchLayer`, `brain_search`
 * returns only entries of that layer (milestone 8 item 27: the builder and the reviewers search
 * the project layer only, so factory wording does not reach product files); `brain_read` still
 * opens any entry, so the factory security rules stay readable.
 */
export function createBrainToolServer(input: {
  reader: BrainReader;
  roots: BrainRoots;
  searchLayer?: BrainLayer;
}): AgentToolServer {
  const { reader, roots, searchLayer } = input;
  const searchDescription =
    searchLayer === undefined
      ? "Search the brain entries (decisions, rules, product notes) of both layers. Returns JSON with the best matches: layer, path, title, status, tags, a snippet, and a score."
      : `Search the brain entries (decisions, rules, product notes) of the ${searchLayer} layer. Returns JSON with the best matches: layer, path, title, status, tags, a snippet, and a score.`;
  const searchSchema = z.object(BRAIN_SEARCH_SHAPE);
  const readSchema = z.object(BRAIN_READ_SHAPE);
  return {
    name: BRAIN_SERVER_NAME,
    instructions:
      "Read-only access to the brain, the long-term memory in two layers (factory and project). Search with brain_search, then open an entry with brain_read before you rely on it.",
    tools: [
      {
        name: "brain_search",
        description: searchDescription,
        inputShape: BRAIN_SEARCH_SHAPE,
        readOnly: true,
        async handler(raw) {
          const parsed = searchSchema.safeParse(raw);
          if (!parsed.success) return invalidInput(parsed.error.issues);
          const { query, tags, limit } = parsed.data;
          const asked = parsed.data.layer;
          // A layer outside the allowed one finds nothing, in the usual result shape.
          const blocked = searchLayer !== undefined && asked !== undefined && asked !== searchLayer;
          const layer = searchLayer ?? asked;
          const result = searchEntries(blocked ? [] : await reader.entries(roots), {
            query,
            ...(tags !== undefined ? { tags } : {}),
            ...(layer !== undefined ? { layer } : {}),
            ...(limit !== undefined ? { limit } : {}),
          });
          return { text: JSON.stringify(result) };
        },
      },
      {
        name: "brain_read",
        description:
          "Read one brain entry by path (brain/<name>.md). Without a layer the project entry wins over the factory one; brain/security.md returns both layers.",
        inputShape: BRAIN_READ_SHAPE,
        readOnly: true,
        async handler(raw) {
          const parsed = readSchema.safeParse(raw);
          if (!parsed.success) return invalidInput(parsed.error.issues);
          return read(await reader.entries(roots), parsed.data.path, parsed.data.layer);
        },
      },
    ],
  };
}
