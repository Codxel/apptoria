import {
  GATE_HOOK_NAMES,
  type GateHookOptions,
  type GateHookState,
  gateHookCommandLine,
  installGateHooks,
  planGateHooks,
  removeGateHooks,
  renderGateHook,
  SqliteProjectRegistry,
} from "@apptoria/adapters";
import { loadRuntimeEnv, type MergeGateStatus, type Project } from "@apptoria/core";
import { riskSettings } from "@apptoria/orchestrator";
import { gateHookSettings } from "./compose.js";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { parse, UsageError } from "./task-command.js";

/**
 * `apptoria hooks status [<project>]`, `apptoria hooks install [<project> | --all] [--print]`, and
 * `apptoria hooks remove [<project> | --all]` (milestone 4 design section 9): the merge hooks of
 * design section 8 in each product repo. `status` exit 0; `install` exit 2 when a product could
 * not be protected; `remove` deletes only the factory's own files.
 */

const USAGE = `Usage: apptoria hooks status [<project>]
       apptoria hooks install [<project> | --all] [--print]
       apptoria hooks remove [<project> | --all]`;

/** How each merge hook state reads in `hooks status` and `doctor`. */
export const GATE_HOOK_STATE_TEXT: Readonly<Record<GateHookState, string>> = {
  current: "installed",
  outdated: "installed, out of date",
  missing: "not installed",
  foreign_hooks_path: "not installed (the product manages its own hooks folder)",
  foreign_hook: "not installed (the product has its own hook)",
  unsupported: "cannot be installed",
};

const PROTECTED: ReadonlySet<MergeGateStatus["status"]> = new Set([
  "installed",
  "updated",
  "current",
]);

async function selectProjects(
  registry: SqliteProjectRegistry,
  tenantId: string,
  name: string | undefined,
  all: boolean,
  required: boolean,
  prefix: string,
): Promise<Project[]> {
  if (name !== undefined && all) throw new UsageError(USAGE);
  const projects = await registry.list(tenantId);
  if (name !== undefined) {
    const project = projects.find((p) => p.projectId === name);
    if (!project)
      throw new UsageError(`Unknown project: ${name}. List them with: ${prefix} projects`);
    return [project];
  }
  if (required && !all) throw new UsageError(USAGE);
  return projects;
}

export async function hooksCommand(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  if (sub !== "status" && sub !== "install" && sub !== "remove") throw new UsageError(USAGE);
  const { values, positionals } = parse(rest, {
    all: { type: "boolean" },
    print: { type: "boolean" },
  });
  if (positionals.length > 1) throw new UsageError(USAGE);
  if (values.print && sub !== "install") throw new UsageError(USAGE);
  if (values.all && sub === "status") throw new UsageError(USAGE);
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const config = await loadFactoryConfig(env.configPath);
  const prefix = commandPrefix(io.env);
  const settings = gateHookSettings(env, config, io);
  const optionsFor = (project: Project): GateHookOptions => ({
    nodePath: settings.nodePath,
    cliEntry: settings.cliEntry,
    home: settings.home,
    ...(settings.dbPath !== undefined ? { dbPath: settings.dbPath } : {}),
    ...(settings.prefix !== undefined ? { prefix: settings.prefix } : {}),
    tenantId: project.tenantId,
    projectId: project.projectId,
  });

  const registry = new SqliteProjectRegistry({ path: env.dbPath });
  let projects: Project[];
  try {
    projects = await selectProjects(
      registry,
      env.tenantId,
      positionals[0],
      Boolean(values.all),
      sub !== "status",
      prefix,
    );
  } finally {
    await registry.close();
  }
  if (projects.length === 0) {
    io.out(`No products yet. Create a task with: ${prefix} task "<text>" --repo <path>`);
    return 0;
  }

  if (sub === "status") {
    if (!riskSettings(config).installHook) {
      io.out(
        "Automatic install: off (risk.installHook: false). Install by hand with: " +
          `${prefix} hooks install <project>`,
      );
    }
    for (const project of projects) {
      try {
        const plan = await planGateHooks(project.location, optionsFor(project));
        const where = plan.hooksDir ? `  ${plan.hooksDir}` : "";
        io.out(`${project.projectId}: ${GATE_HOOK_STATE_TEXT[plan.state]}${where}`);
        if (plan.detail) io.out(`  ${plan.detail}`);
        if (plan.state === "outdated" || plan.state === "missing") {
          io.out(`  Run: ${prefix} hooks install ${project.projectId}`);
        }
        if (plan.state === "foreign_hook" || plan.state === "foreign_hooks_path") {
          io.out(
            `  Run: ${prefix} hooks install ${project.projectId} --print, and add the line it shows to the product's own hook`,
          );
        }
      } catch (error) {
        io.out(`${project.projectId}: cannot be checked: ${(error as Error).message}`);
      }
    }
    return 0;
  }

  if (sub === "remove") {
    for (const project of projects) {
      try {
        const result = await removeGateHooks(project.location);
        const removed = result.removed.length > 0 ? result.removed.join(", ") : "nothing";
        io.out(`${project.projectId}: removed ${removed} from ${result.hooksDir}`);
        if (result.kept.length > 0) {
          io.out(`  Kept the product's own ${result.kept.join(" and ")} hook`);
        }
      } catch (error) {
        io.out(`${project.projectId}: cannot be changed: ${(error as Error).message}`);
      }
    }
    return 0;
  }

  if (values.print) {
    // Writes nothing: the scripts, and the one line for a product's own hook manager.
    for (const project of projects) {
      const options = optionsFor(project);
      io.out(`${project.projectId} (${project.location}):`);
      for (const name of GATE_HOOK_NAMES) {
        io.out(`--- ${name} ---`);
        for (const line of renderGateHook(name, options).trimEnd().split("\n")) io.out(line);
      }
      io.out(
        "For a product with its own hook manager, add this line to its pre-merge-commit hook:",
      );
      io.out(`  ${gateHookCommandLine("pre-merge-commit", options)} || exit 1`);
      io.out("and this line to its post-merge hook:");
      io.out(`  ${gateHookCommandLine("post-merge", options)}`);
    }
    return 0;
  }

  let unprotected = 0;
  for (const project of projects) {
    let status: MergeGateStatus;
    try {
      status = await installGateHooks(project.location, optionsFor(project));
    } catch (error) {
      status = { status: "unsupported", detail: (error as Error).message };
    }
    const where = status.hooksDir ? ` in ${status.hooksDir}` : "";
    io.out(`${project.projectId}: ${status.status}${where}`);
    if (status.detail) io.out(`  ${status.detail}`);
    if (!PROTECTED.has(status.status)) {
      unprotected += 1;
      if (status.status === "foreign_hook" || status.status === "foreign_hooks_path") {
        io.out(
          `  Run: ${prefix} hooks install ${project.projectId} --print, and add the line it shows to the product's own hook`,
        );
      }
    }
  }
  return unprotected > 0 ? 2 : 0;
}
