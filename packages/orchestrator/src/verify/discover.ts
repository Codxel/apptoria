import { join } from "node:path";
import {
  type CiReport,
  type Project,
  type ProjectHost,
  type ProjectVerifyConfig,
  ProjectVerifyConfigSchema,
  type Workspace,
} from "@apptoria/core";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";
export type CommandSource = "brain" | "base" | "head" | "default";
export type CheckKind = "install" | "lint" | "types" | "test";

export type VerifyPlan = {
  install?: string;
  lint?: string;
  types?: string;
  test?: string;
  resolvedFrom: CiReport["commandsResolvedFrom"];
  /** Where each command came from. */
  sources: Partial<Record<CheckKind, CommandSource>>;
  packageManager?: PackageManager;
  /** Programs added to the builder Bash allowlist by `brain/factory.json`. */
  extraAllow: string[];
  /** Problems found while reading the configuration (recorded as notices). */
  problems: string[];
  /** The `ui` block of `brain/factory.json` at the base commit, for screenshots. */
  ui?: ProjectVerifyConfig["ui"];
};

export const NO_TEST_COMMAND = 'No test command found. Add a "test" script or brain/factory.json';

const NPM_TEST_STUB = /no test specified/i;
const TYPE_SCRIPTS = ["typecheck", "type-check", "types"];

type PackageJson = {
  scripts?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
  optionalDependencies?: Record<string, unknown>;
  peerDependencies?: Record<string, unknown>;
};

function parsePackageJson(text: string | undefined, where: string, problems: string[]) {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as unknown;
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      problems.push(`${where} is not a JSON object`);
      return undefined;
    }
    return value as PackageJson;
  } catch (error) {
    problems.push(`${where} is not valid JSON: ${(error as Error).message}`);
    return undefined;
  }
}

function script(pkg: PackageJson | undefined, name: string): string | undefined {
  const value = pkg?.scripts?.[name];
  if (typeof value !== "string" || value.trim() === "") return undefined;
  if (name === "test" && NPM_TEST_STUB.test(value)) return undefined;
  return value;
}

function hasDependencies(pkg: PackageJson | undefined): boolean {
  if (!pkg) return false;
  return [pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies].some(
    (deps) => deps && typeof deps === "object" && Object.keys(deps).length > 0,
  );
}

function dependsOn(pkg: PackageJson | undefined, name: string): boolean {
  return Boolean(
    (pkg?.dependencies && name in pkg.dependencies) ||
      (pkg?.devDependencies && name in pkg.devDependencies),
  );
}

function installCommand(pm: PackageManager, hasLockfile: boolean): string {
  if (!hasLockfile) return `${pm} install`;
  switch (pm) {
    case "npm":
      return "npm ci";
    case "pnpm":
      return "pnpm install --frozen-lockfile";
    case "yarn":
      return "yarn install --frozen-lockfile";
    case "bun":
      return "bun install --frozen-lockfile";
  }
}

function tscCommand(pm: PackageManager): string {
  return pm === "npm" ? "npx --no-install tsc --noEmit" : `${pm} exec tsc --noEmit`;
}

/**
 * Verification command discovery (design 7.4). `brain/factory.json` and every script are read at
 * the base commit, so a builder cannot weaken an existing check: a script that exists at the base
 * runs with its base content, and only scripts added on the task branch come from HEAD.
 */
export async function discoverVerification(input: {
  host: ProjectHost;
  project: Project;
  workspace: Workspace;
  pathExists: (path: string) => boolean;
}): Promise<VerifyPlan> {
  const { host, project, workspace } = input;
  const problems: string[] = [];
  const base = workspace.baseSha;
  const head = workspace.branch;

  let brainConfig: ProjectVerifyConfig | undefined;
  const factoryJson = await host.readFileAt(project, base, "brain/factory.json");
  if (factoryJson !== undefined) {
    try {
      const parsed = ProjectVerifyConfigSchema.safeParse(JSON.parse(factoryJson));
      if (parsed.success) brainConfig = parsed.data;
      else problems.push(`brain/factory.json does not match its schema: ${parsed.error.message}`);
    } catch (error) {
      problems.push(`brain/factory.json is not valid JSON: ${(error as Error).message}`);
    }
  }

  const basePkg = parsePackageJson(
    await host.readFileAt(project, base, "package.json"),
    "package.json at the base commit",
    problems,
  );
  const headPkg = parsePackageJson(
    await host.readFileAt(project, head, "package.json"),
    "package.json on the task branch",
    problems,
  );
  const pkg = headPkg ?? basePkg;

  const exists = async (path: string) => (await host.readFileAt(project, head, path)) !== undefined;
  let pm: PackageManager | undefined;
  let hasLockfile = false;
  if (pkg) {
    if (await exists("pnpm-lock.yaml")) pm = "pnpm";
    else if (await exists("yarn.lock")) pm = "yarn";
    else if ((await exists("bun.lockb")) || (await exists("bun.lock"))) pm = "bun";
    else pm = "npm";
    hasLockfile = pm !== "npm" || (await exists("package-lock.json"));
  }

  const plan: VerifyPlan = {
    resolvedFrom: "none",
    sources: {},
    extraAllow: brainConfig?.commands?.allow ?? [],
    problems,
    ...(pm ? { packageManager: pm } : {}),
    ...(brainConfig?.ui !== undefined ? { ui: brainConfig.ui } : {}),
  };

  const fromScript = (name: string): { command: string; source: CommandSource } | undefined => {
    if (!pm) return undefined;
    const atBase = script(basePkg, name);
    const atHead = script(headPkg, name);
    if (atBase !== undefined) {
      // Same content: run it through the package manager. Changed: run the base content itself.
      return { command: atHead === atBase ? `${pm} run ${name}` : atBase, source: "base" };
    }
    if (atHead !== undefined) return { command: `${pm} run ${name}`, source: "head" };
    return undefined;
  };

  const set = (kind: CheckKind, found: { command: string; source: CommandSource } | undefined) => {
    if (!found) return;
    plan[kind] = found.command;
    plan.sources[kind] = found.source;
  };

  const brainVerify = brainConfig?.verify;
  type Found = { command: string; source: CommandSource } | undefined;
  const fromBrain = (kind: CheckKind): Found =>
    brainVerify?.[kind]
      ? { command: brainVerify[kind] as string, source: "brain" as const }
      : undefined;

  set("lint", fromBrain("lint") ?? fromScript("lint"));
  let types: Found = fromBrain("types");
  for (const name of TYPE_SCRIPTS) types ??= fromScript(name);
  if (!types && pm && dependsOn(pkg, "typescript") && (await exists("tsconfig.json"))) {
    types = { command: tscCommand(pm), source: "default" };
  }
  set("types", types);
  set("test", fromBrain("test") ?? fromScript("test"));

  const installFromBrain = fromBrain("install");
  if (installFromBrain) {
    set("install", installFromBrain);
  } else if (
    pm &&
    hasDependencies(pkg) &&
    !input.pathExists(join(workspace.path, "node_modules"))
  ) {
    set("install", { command: installCommand(pm, hasLockfile), source: "default" });
  }

  const sources = Object.values(plan.sources);
  plan.resolvedFrom = sources.includes("brain")
    ? "brain"
    : sources.includes("head")
      ? "head"
      : sources.includes("base")
        ? "base"
        : sources.includes("default")
          ? "default"
          : "none";
  return plan;
}
