import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  type BrainEntry,
  type BrainLayer,
  type BrainReader,
  type BrainRoots,
  type BrainSnapshot,
  isLessonPath,
  parseDecision,
  parseLesson,
} from "@apptoria/core";

export { parseDecision };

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

/** Top-level folders of a layer that are not brain entries (milestone 5 design 4.3). */
const SKIPPED_TOP_FOLDERS = new Set(["templates"]);

/**
 * All `.md` files under `dir`, as forward-slash paths relative to it, sorted. The top-level
 * `templates/` folder is skipped, so template files never become entries.
 */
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
      if (entry.isDirectory()) {
        if (!rel && SKIPPED_TOP_FOLDERS.has(entry.name.toLowerCase())) continue;
        await walk(child);
      } else if (entry.isFile() && entry.name.endsWith(".md")) out.push(child);
    }
  };
  await walk("");
  return out.sort();
}

/** One Markdown file of a layer: its path relative to the layer and where it is read from. */
type LayerFile = { rel: string; abs: string };

/**
 * `BrainReader` over two `brain/` folders: the factory layer (`roots.factoryBrainDir`, which is
 * itself a `brain/` folder, plus `roots.factoryLearnedDir` when set) and the project layer
 * (`<roots.projectRoot>/brain`). Paths are reported as `brain/<relative>` with forward slashes.
 * On the same path the tracked factory file wins over the learned one (milestone 5 design 4.3).
 */
export class FileBrainReader implements BrainReader {
  /** The folders of a layer, in priority order. */
  private layerDirs(roots: BrainRoots, layer: BrainLayer): string[] {
    if (layer === "project") return [resolve(roots.projectRoot, "brain")];
    const dirs = [resolve(roots.factoryBrainDir)];
    if (roots.factoryLearnedDir !== undefined) dirs.push(resolve(roots.factoryLearnedDir));
    return dirs;
  }

  private async layerFiles(roots: BrainRoots, layer: BrainLayer): Promise<LayerFile[]> {
    const seen = new Map<string, LayerFile>();
    for (const dir of this.layerDirs(roots, layer)) {
      for (const rel of await listMarkdown(dir)) {
        if (!seen.has(rel)) seen.set(rel, { rel, abs: join(dir, ...rel.split("/")) });
      }
    }
    return [...seen.values()].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  }

  private async readLayer(
    roots: BrainRoots,
    layer: BrainLayer,
    snapshot: BrainSnapshot,
  ): Promise<void> {
    const files = await this.layerFiles(roots, layer);
    const byRel = new Map(files.map((f) => [f.rel, f]));
    const core = new Set<string>(CORE_BRAIN_FILES);
    for (const name of CORE_BRAIN_FILES) {
      const file = byRel.get(name);
      if (!file) continue;
      const text = await readIfExists(file.abs);
      if (text !== undefined) snapshot.core.push({ layer, path: `brain/${name}`, text });
    }
    for (const { rel, abs } of files) {
      if (core.has(rel)) continue;
      const path = `brain/${rel}`;
      if (/^decisions\/[^/]+\.md$/.test(rel)) {
        const text = await readIfExists(abs);
        const parsed = text === undefined ? undefined : parseDecision(text, layer, path);
        if (parsed) {
          snapshot.decisions.push(parsed);
          continue;
        }
      }
      if (isLessonPath(path)) {
        const text = await readIfExists(abs);
        if (text !== undefined) {
          snapshot.lessons.push(parseLesson(text, layer, path));
          continue;
        }
      }
      snapshot.others.push({ layer, path });
    }
  }

  async snapshot(roots: BrainRoots): Promise<BrainSnapshot> {
    const snapshot: BrainSnapshot = { core: [], decisions: [], others: [], lessons: [] };
    await this.readLayer(roots, "factory", snapshot);
    await this.readLayer(roots, "project", snapshot);
    return snapshot;
  }

  /**
   * Every Markdown entry of both layers, factory first, each sorted by path. A decision record
   * takes its title, status, and tags from its header, and so does a lesson; any other entry
   * takes its title from the first `# ` heading, else the file name.
   */
  async entries(roots: BrainRoots): Promise<BrainEntry[]> {
    const out: BrainEntry[] = [];
    for (const layer of ["factory", "project"] as const) {
      for (const { rel, abs } of await this.layerFiles(roots, layer)) {
        const text = await readIfExists(abs);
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
        if (isLessonPath(path)) {
          const lesson = parseLesson(text, layer, path);
          out.push({
            layer,
            path,
            title: lesson.title,
            status: lesson.status,
            tags: lesson.tags,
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
    const inner = normalized.slice("brain/".length);
    if (inner.split("/")[0]?.toLowerCase() === "templates") return false;
    for (const dir of this.layerDirs(roots, layer)) {
      const abs = resolve(dir, ...inner.split("/"));
      const rel = relative(dir, abs);
      if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false;
      try {
        if ((await stat(abs)).isFile()) return true;
      } catch (error) {
        const code = errorCode(error);
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      }
    }
    return false;
  }
}
