import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import {
  ensureNoHooksDir,
  git,
  LocalGitProjectHost,
  SqliteProjectRegistry,
} from "@apptoria/adapters";
import {
  loadRuntimeEnv,
  type Project,
  renderTemplate,
  STACK_ID_PATTERN,
  type StackProfile,
  StackProfileSchema,
  type TemplateValues,
} from "@apptoria/core";
import { defaultFactoryBrainDir, gateHookSettings } from "./compose.js";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { parse, UsageError } from "./task-command.js";

/**
 * `apptoria new <project> [--stack web] [--name "<display name>"] [--lang es|en] [--dir <path>]`
 * and `apptoria new --list-stacks` (milestone 5 design 9.3): a new local product repo from a
 * stack profile's template brain, one commit, registered, with the merge hooks. Calls no model,
 * needs no key, uses no network, and installs nothing.
 */

const USAGE = `Usage: apptoria new <project> [--stack web] [--name "<display name>"] [--lang es|en] [--dir <path>]
       apptoria new --list-stacks`;

export const DEFAULT_STACK = "web";

/** A stack profile with its template folder. */
export type StackTemplate = { profile: StackProfile; dir: string };

/** `<factory brain>/templates`. */
export function templatesDir(factoryBrainDir: string): string {
  return join(factoryBrainDir, "templates");
}

/** Every stack profile under `templates/`, by id. A folder without a valid `stack.json` is skipped. */
export async function listStacks(factoryBrainDir: string): Promise<StackTemplate[]> {
  const root = templatesDir(factoryBrainDir);
  if (!existsSync(root)) return [];
  const out: StackTemplate[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !STACK_ID_PATTERN.test(entry.name)) continue;
    const stack = await readStack(join(root, entry.name)).catch(() => undefined);
    if (stack && stack.profile.id === entry.name) out.push(stack);
  }
  return out.sort((a, b) => (a.profile.id < b.profile.id ? -1 : 1));
}

async function readStack(dir: string): Promise<StackTemplate> {
  const text = await readFile(join(dir, "stack.json"), "utf8");
  return { profile: StackProfileSchema.parse(JSON.parse(text)), dir };
}

/** Every file under `<template>/files`, relative with forward slashes, sorted. */
export async function templateFiles(dir: string): Promise<string[]> {
  const root = join(dir, "files");
  const out: string[] = [];
  const walk = async (rel: string) => {
    for (const entry of await readdir(join(root, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) await walk(child);
      else if (entry.isFile()) out.push(child);
    }
  };
  await walk("");
  return out.sort();
}

/** The template files rendered with `values`, as `{ path, text }`, LF line endings. */
export async function renderStack(
  stack: StackTemplate,
  values: TemplateValues,
): Promise<{ path: string; text: string }[]> {
  const out: { path: string; text: string }[] = [];
  for (const path of await templateFiles(stack.dir)) {
    const raw = await readFile(join(stack.dir, "files", ...path.split("/")), "utf8");
    try {
      out.push({ path, text: renderTemplate(raw.replace(/\r\n?/g, "\n"), values) });
    } catch (error) {
      throw new Error(`Template ${stack.profile.id}, ${path}: ${(error as Error).message}`);
    }
  }
  return out;
}

function localDate(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/") && !/^[A-Za-z]:/.test(rel));
}

/** The nearest folder of `path` (or `path` itself) that exists. */
function nearestExisting(path: string): string {
  let at = resolve(path);
  while (!existsSync(at)) {
    const up = dirname(at);
    if (up === at) break;
    at = up;
  }
  return at;
}

/**
 * Refuses a target inside another git repository (design 9.3 step 2), unless that repository
 * ignores the folder, as the factory clone ignores its data folder (`.apptoria/projects/<project>`):
 * an ignored nested repo is never part of the outer one.
 */
async function checkNotNested(target: string, noHooksDir: string) {
  const from = nearestExisting(target);
  const top = await git(["rev-parse", "--show-toplevel"], {
    cwd: from,
    allowFailure: true,
    noHooksDir,
  });
  if (top.exitCode !== 0) return;
  const outer = resolve(top.stdout.trim());
  const rel = relative(outer, target).replaceAll("\\", "/");
  const ignored = await git(["check-ignore", "-q", "--no-index", "--", `${rel}/`], {
    cwd: outer,
    allowFailure: true,
    noHooksDir,
  });
  if (ignored.exitCode !== 0) {
    throw new UsageError(
      `${target} is inside the git repository at ${outer}. Pick a folder outside it, or one it ignores, with --dir <path>`,
    );
  }
}

export async function newCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    stack: { type: "string" },
    name: { type: "string" },
    lang: { type: "string" },
    dir: { type: "string" },
    "list-stacks": { type: "boolean" },
  });
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const brainDir = env.factoryBrainDir ?? defaultFactoryBrainDir();
  const stacks = await listStacks(brainDir);
  const prefix = commandPrefix(io.env);

  if (values["list-stacks"]) {
    if (positionals.length > 0) throw new UsageError(USAGE);
    if (stacks.length === 0) io.out(`No stack profiles under ${templatesDir(brainDir)}`);
    for (const { profile } of stacks) {
      io.out(`${profile.id.padEnd(10)} ${profile.title}: ${profile.summary}`);
    }
    return 0;
  }
  if (positionals.length !== 1) throw new UsageError(USAGE);
  const projectId = positionals[0] as string;
  if (!/^[A-Za-z0-9._-]+$/.test(projectId) || projectId === "." || projectId === "..") {
    throw new UsageError(`Invalid project id ${JSON.stringify(projectId)}`);
  }
  let language = "en";
  if (values.lang !== undefined) {
    if (values.lang !== "es" && values.lang !== "en") {
      throw new UsageError("--lang must be es or en");
    }
    language = values.lang;
  }
  const projectName =
    typeof values.name === "string" && values.name.trim() ? values.name.trim() : projectId;
  if (/[\r\n]/.test(projectName)) throw new UsageError("--name must be one line");
  const stackId = typeof values.stack === "string" ? values.stack : DEFAULT_STACK;
  const stack = stacks.find((s) => s.profile.id === stackId);
  if (!stack) {
    io.err(
      `Unknown stack profile: ${stackId}. Known: ${stacks.map((s) => s.profile.id).join(", ") || "none"}. List them with: ${prefix} new --list-stacks`,
    );
    return 1;
  }

  const registry = new SqliteProjectRegistry({ path: env.dbPath });
  try {
    const existing = await registry.get({ tenantId: env.tenantId, projectId });
    if (existing) {
      throw new UsageError(
        `Project ${projectId} is already registered to ${existing.location}. Pick another id.`,
      );
    }
    const target = resolve(
      typeof values.dir === "string" && values.dir.trim()
        ? resolve(io.cwd ?? process.cwd(), values.dir)
        : join(env.projectsDir, projectId),
    );
    if (existsSync(target) && (await readdir(target)).length > 0) {
      throw new UsageError(`${target} is not empty. Pick a new or empty folder with --dir <path>`);
    }
    const noHooksDir = ensureNoHooksDir(join(env.tempDir, "no-hooks"));
    await checkNotNested(target, noHooksDir);
    if (!isInside(target, io.factoryRoot)) {
      io.out(`Note: ${target} is outside the factory folder (${io.factoryRoot}).`);
    }

    const files = await renderStack(stack, {
      projectId,
      projectName,
      date: localDate(new Date()),
      language,
      operator: env.operator,
    });
    const created = !existsSync(target);
    await mkdir(target, { recursive: true });
    try {
      const run = (args: string[]) => git(args, { cwd: target, noHooksDir });
      await run(["init", "--quiet", "-b", "main"]);
      for (const f of files) {
        const abs = join(target, ...f.path.split("/"));
        await mkdir(dirname(abs), { recursive: true });
        await writeFile(abs, f.text, "utf8");
      }
      await run(["add", "-A"]);
      await run(["commit", "--quiet", "--no-verify", "-m", `Start ${projectName}`]);

      const config = await loadFactoryConfig(env.configPath);
      const host = new LocalGitProjectHost({
        worktreesDir: env.worktreesDir,
        noHooksDir,
        gateHook: gateHookSettings(env, config, io),
      });
      const draft: Project = { tenantId: env.tenantId, projectId, location: target, createdAt: "" };
      await host.inspect(draft);
      const gate = await host.ensureMergeGate(draft);
      const project = await registry.upsert({
        tenantId: env.tenantId,
        projectId,
        location: target,
      });
      io.out(`Created ${project.projectId} at ${target}`);
      io.out(
        `Stack: ${stack.profile.id} (${stack.profile.title}); profile ${stack.profile.profile}`,
      );
      io.out(`One commit: Start ${projectName}. Merge hooks: ${gate.status}. Nothing was pushed.`);
      io.out("Next:");
      io.out(`  ${prefix} task "${stack.profile.firstTask}" --repo "${target}" --kind new_project`);
      return 0;
    } catch (error) {
      // Leave nothing behind: the folder it created, or the contents of the empty one it was given.
      if (created) {
        await rm(target, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
      } else {
        for (const name of await readdir(target).catch(() => [] as string[])) {
          await rm(join(target, name), { recursive: true, force: true, maxRetries: 3 }).catch(
            () => undefined,
          );
        }
      }
      throw error;
    }
  } finally {
    await registry.close();
  }
}
