/**
 * The project map (milestone 8 item 19): a short text map of a product made by code from its
 * tracked files at a commit, so the supervisor, the builder, and the reviewers find files without
 * listing folders. No model call. Everything here is pure.
 */

/** Longest map, in characters. */
export const MAX_PROJECT_MAP_CHARS = 6000;
/** A file with more lines than this is listed as large. */
export const LARGE_FILE_LINES = 300;

export type ProjectMapInput = {
  /** Tracked files, forward slashes. */
  files: readonly string[];
  /** Lines of text files, by path. Optional: without it there is no list of large files. */
  lines?: Readonly<Record<string, number>>;
  /** Scripts of the package manifests, by manifest path. */
  scripts?: readonly { path: string; scripts: readonly string[] }[];
  /** The product's shared files that exist (`resolveSharedFiles`). */
  shared?: readonly string[];
};

const CODE_EXTENSIONS = new Set([
  "ts",
  "tsx",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "vue",
  "svelte",
  "astro",
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "rb",
  "php",
  "cs",
  "swift",
  "dart",
  "html",
  "css",
  "scss",
  "sql",
]);

const extension = (path: string): string => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

/**
 * Whether a product already has code (milestone 8 item 18): a tracked source file outside
 * `brain/`. A product with only a README, docs, and the brain has none.
 */
export function hasCode(files: readonly string[]): boolean {
  return files.some((f) => !f.startsWith("brain/") && CODE_EXTENSIONS.has(extension(f)));
}

const TEST_SEGMENT = /^(test|tests|__tests__|spec|specs|e2e|cypress|playwright)$/i;
const TEST_FILE = /\.(test|spec)\.[a-z0-9]+$/i;

/** Folders that hold tests: a test folder name, or the folder of a `*.test.*` file. */
export function testFolders(files: readonly string[]): { folder: string; files: number }[] {
  const counts = new Map<string, number>();
  for (const file of files) {
    const parts = file.split("/");
    const at = parts.findIndex((p, i) => i < parts.length - 1 && TEST_SEGMENT.test(p));
    let folder: string | undefined;
    if (at >= 0) folder = `${parts.slice(0, at + 1).join("/")}/`;
    else if (TEST_FILE.test(file))
      folder = parts.length > 1 ? `${parts.slice(0, -1).join("/")}/` : "./";
    if (folder !== undefined) counts.set(folder, (counts.get(folder) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([folder, n]) => ({ folder, files: n }))
    .sort((a, b) => b.files - a.files || a.folder.localeCompare(b.folder));
}

const PAGE_FILE = /^(page|layout)\.(tsx|jsx|ts|js|mdx)$/;
const ROUTE_FILE = /^route\.(ts|js|mjs)$/;
const PAGES_EXT = /\.(tsx|jsx|ts|js|mdx)$/;

/** One route of the web stack: its URL path and the file that serves it. */
export type MapRoute = { route: string; file: string; kind: "page" | "api" };

/**
 * The route tree of a web product: Next.js `app/` (`page` and `route` files, route groups left
 * out) and `pages/` (files by name, `index` as the folder, `_app` and `_document` left out), with
 * or without `src/` in front.
 */
export function webRoutes(files: readonly string[]): MapRoute[] {
  const out: MapRoute[] = [];
  for (const file of files) {
    const app = /^(?:src\/)?app\/(.*)$/.exec(file);
    if (app) {
      const rest = (app[1] as string).split("/");
      const name = rest.pop() as string;
      const isPage = PAGE_FILE.test(name) && name.startsWith("page.");
      const isRoute = ROUTE_FILE.test(name);
      if (!isPage && !isRoute) continue;
      const segments = rest.filter((s) => !/^\(.*\)$/.test(s) && !s.startsWith("@"));
      out.push({ route: `/${segments.join("/")}`, file, kind: isRoute ? "api" : "page" });
      continue;
    }
    const pages = /^(?:src\/)?pages\/(.*)$/.exec(file);
    if (pages && PAGES_EXT.test(file)) {
      const rest = (pages[1] as string).replace(PAGES_EXT, "").split("/");
      if (rest.some((s) => s.startsWith("_"))) continue;
      if (rest[rest.length - 1] === "index") rest.pop();
      out.push({
        route: `/${rest.join("/")}`,
        file,
        kind: rest[0] === "api" ? "api" : "page",
      });
    }
  }
  return out.sort((a, b) => a.route.localeCompare(b.route) || a.file.localeCompare(b.file));
}

/** Top folders with their file counts, and the second level of each when it has subfolders. */
export function folderCounts(
  files: readonly string[],
): { folder: string; files: number; sub: { folder: string; files: number }[] }[] {
  const top = new Map<string, { files: number; sub: Map<string, number> }>();
  let rootFiles = 0;
  for (const file of files) {
    const parts = file.split("/");
    if (parts.length === 1) {
      rootFiles += 1;
      continue;
    }
    const head = parts[0] as string;
    const entry = top.get(head) ?? { files: 0, sub: new Map<string, number>() };
    entry.files += 1;
    if (parts.length > 2) {
      const second = `${head}/${parts[1]}/`;
      entry.sub.set(second, (entry.sub.get(second) ?? 0) + 1);
    }
    top.set(head, entry);
  }
  const out = [...top.entries()]
    .map(([folder, e]) => ({
      folder: `${folder}/`,
      files: e.files,
      sub: [...e.sub.entries()]
        .map(([f, n]) => ({ folder: f, files: n }))
        .sort((a, b) => b.files - a.files || a.folder.localeCompare(b.folder)),
    }))
    .sort((a, b) => b.files - a.files || a.folder.localeCompare(b.folder));
  if (rootFiles > 0) out.push({ folder: "(root files)", files: rootFiles, sub: [] });
  return out;
}

/** A list cut to `max` lines, with a last line that says how many were left out. */
function capped(lines: readonly string[], max: number): string[] {
  if (lines.length <= max) return [...lines];
  return [...lines.slice(0, max), `- ... and ${lines.length - max} more`];
}

/**
 * The map text: top folders with file counts, the route tree, files over 300 lines, test folders,
 * package scripts, and the shared files, in at most `MAX_PROJECT_MAP_CHARS` characters (long
 * lists are cut first, then the whole text).
 */
export function renderProjectMap(input: ProjectMapInput): string {
  const files = [...input.files].sort();
  const build = (limit: number): string => {
    const sections: string[] = [`Tracked files: ${files.length}`];
    const folders = folderCounts(files);
    const folderLines: string[] = [];
    for (const f of folders) {
      folderLines.push(`- ${f.folder} ${f.files}`);
      for (const s of f.sub.slice(0, Math.max(2, Math.floor(limit / 3)))) {
        folderLines.push(`  - ${s.folder} ${s.files}`);
      }
    }
    sections.push(["Folders (files):", ...capped(folderLines, limit * 2)].join("\n"));
    const routes = webRoutes(files);
    if (routes.length > 0) {
      sections.push(
        [
          "Routes:",
          ...capped(
            routes.map((r) => `- ${r.route}${r.kind === "api" ? " (api)" : ""} ${r.file}`),
            limit * 2,
          ),
        ].join("\n"),
      );
    }
    if (input.lines) {
      const lines = input.lines;
      const large = files
        .filter((f) => (lines[f] ?? 0) > LARGE_FILE_LINES)
        .sort((a, b) => (lines[b] ?? 0) - (lines[a] ?? 0) || a.localeCompare(b))
        .map((f) => `- ${f} ${lines[f]} lines`);
      if (large.length > 0) {
        sections.push(
          [`Files over ${LARGE_FILE_LINES} lines:`, ...capped(large, limit)].join("\n"),
        );
      }
    }
    const tests = testFolders(files).map((t) => `- ${t.folder} ${t.files}`);
    if (tests.length > 0)
      sections.push(["Test folders (files):", ...capped(tests, limit)].join("\n"));
    const scripts = (input.scripts ?? []).filter((s) => s.scripts.length > 0);
    if (scripts.length > 0) {
      sections.push(
        [
          "Package scripts:",
          ...capped(
            scripts.map((s) => `- ${s.path}: ${s.scripts.join(", ")}`),
            limit,
          ),
        ].join("\n"),
      );
    }
    if ((input.shared ?? []).length > 0) {
      sections.push(
        `Shared files (other tasks change them too): ${(input.shared ?? []).join(", ")}`,
      );
    }
    return sections.join("\n\n");
  };
  for (const limit of [40, 25, 15, 8, 4]) {
    const text = build(limit);
    if (text.length <= MAX_PROJECT_MAP_CHARS) return text;
  }
  const text = build(2);
  return text.length <= MAX_PROJECT_MAP_CHARS
    ? text
    : `${text.slice(0, MAX_PROJECT_MAP_CHARS - 20).trimEnd()}\n[map cut]`;
}
