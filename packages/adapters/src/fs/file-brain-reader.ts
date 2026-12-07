import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  BrainDecision,
  BrainEntry,
  BrainLayer,
  BrainReader,
  BrainRoots,
  BrainSnapshot,
} from "@apptoria/core";

/** Files every agent reads, in this order. Missing ones are skipped. */
export const CORE_BRAIN_FILES = [
  "product.md",
  "architecture.md",
  "conventions.md",
  "security.md",
  "glossary.md",
] as const;

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return undefined;
    throw error;
  }
}

/** All `.md` files under `dir`, as forward-slash paths relative to it, sorted. */
async function listMarkdown(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (rel: string): Promise<void> => {
    let entries: Dirent[];
    try {
      entries = await readdir(rel ? join(dir, rel) : dir, { withFileTypes: true });
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return;
      throw error;
    }
    for (const entry of entries) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile() && entry.name.endsWith(".md")) out.push(child);
    }
  };
  await walk("");
  return out.sort();
}

/**
 * Parses a decision record header: `# NNNN. Title`, `- Status: ...`, `- Tags: a, b`, and the first
 * paragraph under `## Decision`. Returns undefined when the title line does not match.
 */
export function parseDecision(
  text: string,
  layer: BrainLayer,
  path: string,
): BrainDecision | undefined {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let id: string | undefined;
  let title = "";
  let status = "";
  let tags: string[] = [];
  let decision = "";
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).trim();
    const heading = /^#\s+(\d{4})\.\s+(.+)$/.exec(line);
    if (heading && id === undefined) {
      id = heading[1] as string;
      title = (heading[2] as string).trim();
      continue;
    }
    const field = /^-\s+(Status|Tags):\s*(.*)$/i.exec(line);
    if (field) {
      const value = (field[2] as string).trim();
      if ((field[1] as string).toLowerCase() === "status") {
        if (!status) status = value;
      } else if (tags.length === 0) {
        tags = value
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t.length > 0);
      }
      continue;
    }
    if (/^##\s+Decision\s*$/i.test(line) && !decision) {
      const paragraph: string[] = [];
      let j = i + 1;
      while (j < lines.length && (lines[j] as string).trim() === "") j++;
      for (; j < lines.length; j++) {
        const next = (lines[j] as string).trim();
        if (next === "" || next.startsWith("#")) break;
        paragraph.push(next);
      }
      decision = paragraph.join(" ");
      i = j - 1;
    }
  }
  if (id === undefined) return undefined;
  return { layer, path, id, title, status, tags, decision };
}

/**
 * `BrainReader` over two `brain/` folders: the factory layer (`roots.factoryBrainDir`, which is
 * itself a `brain/` folder) and the project layer (`<roots.projectRoot>/brain`). Paths are
 * reported as `brain/<relative>` with forward slashes.
 */
export class FileBrainReader implements BrainReader {
  private layerDir(roots: BrainRoots, layer: BrainLayer): string {
    return layer === "factory"
      ? resolve(roots.factoryBrainDir)
      : resolve(roots.projectRoot, "brain");
  }

  private async readLayer(dir: string, layer: BrainLayer, snapshot: BrainSnapshot): Promise<void> {
    const files = await listMarkdown(dir);
    const core = new Set<string>(CORE_BRAIN_FILES);
    for (const name of CORE_BRAIN_FILES) {
      if (!files.includes(name)) continue;
      const text = await readIfExists(join(dir, name));
      if (text !== undefined) snapshot.core.push({ layer, path: `brain/${name}`, text });
    }
    for (const rel of files) {
      if (core.has(rel)) continue;
      const path = `brain/${rel}`;
      if (/^decisions\/[^/]+\.md$/.test(rel)) {
        const text = await readIfExists(join(dir, ...rel.split("/")));
        const parsed = text === undefined ? undefined : parseDecision(text, layer, path);
        if (parsed) {
          snapshot.decisions.push(parsed);
          continue;
        }
      }
      snapshot.others.push({ layer, path });
    }
  }

  async snapshot(roots: BrainRoots): Promise<BrainSnapshot> {
    const snapshot: BrainSnapshot = { core: [], decisions: [], others: [] };
    await this.readLayer(this.layerDir(roots, "factory"), "factory", snapshot);
    await this.readLayer(this.layerDir(roots, "project"), "project", snapshot);
    return snapshot;
  }

  /**
   * Every Markdown entry of both layers, factory first, each sorted by path. A decision record
   * takes its title, status, and tags from its header; any other entry takes its title from the
   * first `# ` heading, else the file name.
   */
  async entries(roots: BrainRoots): Promise<BrainEntry[]> {
    const out: BrainEntry[] = [];
    for (const layer of ["factory", "project"] as const) {
      const dir = this.layerDir(roots, layer);
      for (const rel of await listMarkdown(dir)) {
        const text = await readIfExists(join(dir, ...rel.split("/")));
        if (text === undefined) continue;
        const path = `brain/${rel}`;
        const decision = /^decisions\/[^/]+\.md$/.test(rel)
          ? parseDecision(text, layer, path)
          : undefined;
        if (decision) {
          out.push({
            layer,
            path,
            title: decision.title ? `${decision.id}. ${decision.title}` : decision.id,
            ...(decision.status ? { status: decision.status } : {}),
            tags: decision.tags,
            text,
          });
          continue;
        }
        const heading = /^#\s+(.+)$/m.exec(text.replace(/\r\n?/g, "\n"));
        const title = heading ? (heading[1] as string).trim() : (rel.split("/").pop() as string);
        out.push({ layer, path, title, tags: [], text });
      }
    }
    return out;
  }

  async exists(roots: BrainRoots, layer: BrainLayer, path: string): Promise<boolean> {
    const normalized = path.replaceAll("\\", "/");
    if (!normalized.startsWith("brain/")) return false;
    const dir = this.layerDir(roots, layer);
    const abs = resolve(dir, ...normalized.slice("brain/".length).split("/"));
    const rel = relative(dir, abs);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
    try {
      return (await stat(abs)).isFile();
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT" || code === "ENOTDIR") return false;
      throw error;
    }
  }
}
