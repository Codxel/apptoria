import {
  hasCode,
  ProjectVerifyConfigSchema,
  renderProjectMap,
  resolveSharedFiles,
  type Workspace,
} from "@apptoria/core";
import { type Ctx, event, loadProject } from "./context.js";

/** Run-log path of the cached map of one commit (milestone 8 item 19). */
export const projectMapPath = (sha: string) => `project-map/${sha}.txt`;

/** Package manifests read for their scripts: the root one and a few nested ones. */
const MAX_MANIFESTS = 6;

function manifestPaths(files: readonly string[]): string[] {
  return files
    .filter((f) => /(^|\/)package\.json$/.test(f) && !f.includes("node_modules/"))
    .filter((f) => f.split("/").length <= 3)
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))
    .slice(0, MAX_MANIFESTS);
}

function scriptNames(text: string | undefined): string[] {
  if (text === undefined) return [];
  try {
    const json: unknown = JSON.parse(text);
    if (typeof json !== "object" || json === null) return [];
    const scripts = (json as { scripts?: unknown }).scripts;
    if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return [];
    return Object.keys(scripts);
  } catch {
    return [];
  }
}

/**
 * The project map of the workspace's head commit (milestone 8 item 19), made by code from the
 * tracked files and cached in the run folder per commit. Undefined when it cannot be made: the
 * prompts then go without it, and one notice says why.
 */
export async function projectMapFor(ctx: Ctx, ws: Workspace): Promise<string | undefined> {
  try {
    const head = await ctx.d.host.head(ws);
    const path = projectMapPath(head.sha);
    const cached = await ctx.d.runLog.readText(ctx.ref, path);
    if (cached !== undefined) return cached;
    const files = await ctx.d.host.listFiles(ws);
    const lines = ctx.d.host.lineCounts ? await ctx.d.host.lineCounts(ws, head.sha) : undefined;
    const project = await loadProject(ctx);
    const scripts: { path: string; scripts: string[] }[] = [];
    for (const manifest of manifestPaths(files)) {
      const names = scriptNames(await ctx.d.host.readFileAt(project, head.sha, manifest));
      if (names.length > 0) scripts.push({ path: manifest, scripts: names });
    }
    let config: unknown;
    try {
      const text = await ctx.d.host.readFileAt(project, head.sha, "brain/factory.json");
      config = text === undefined ? undefined : JSON.parse(text);
    } catch {
      config = undefined;
    }
    const parsed = ProjectVerifyConfigSchema.safeParse(config);
    const tracked = new Set(files.map((f) => f.toLowerCase()));
    const shared = resolveSharedFiles(parsed.success ? parsed.data : undefined)
      .map((s) => s.path)
      .filter((p) => tracked.has(p.toLowerCase()));
    const map = renderProjectMap({
      files,
      ...(lines !== undefined ? { lines } : {}),
      scripts,
      shared,
    });
    await ctx.d.runLog.writeText(ctx.ref, path, map, "internal");
    return map;
  } catch (error) {
    await event(ctx, {
      type: "notice",
      note: `Project map not made: ${error instanceof Error ? error.message : String(error)}`,
    });
    return undefined;
  }
}

/** Whether the product already has code at the workspace head (milestone 8 item 18). */
export async function productHasCode(ctx: Ctx, ws: Workspace): Promise<boolean> {
  try {
    return hasCode(await ctx.d.host.listFiles(ws));
  } catch {
    return false;
  }
}
