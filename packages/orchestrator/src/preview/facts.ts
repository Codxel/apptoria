import {
  type PackageManagerName,
  type PreviewCommands,
  type Project,
  type ProjectHost,
  type ProjectVerifyConfig,
  ProjectVerifyConfigSchema,
  resolvePreviewCommands,
} from "@apptoria/core";

/** What a preview needs to know about the product at one commit (milestone 6 design 5.3, 7.1). */
export type PreviewFacts = {
  factoryJson?: ProjectVerifyConfig;
  packageJson?: { scripts?: Record<string, unknown> };
  /** The first 2,000 characters of `PREVIEW.md`. */
  previewMd?: string;
  packageManager: PackageManagerName;
  hasLockfile: boolean;
  commands: PreviewCommands;
};

function parseObject(text: string | undefined): Record<string, unknown> | undefined {
  if (text === undefined) return undefined;
  try {
    const value = JSON.parse(text) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Reads `brain/factory.json`, `package.json`, `PREVIEW.md`, and the lock files at `ref` and
 * resolves the preview commands. A file that does not parse counts as missing.
 */
export async function readPreviewFacts(
  host: Pick<ProjectHost, "readFileAt">,
  project: Project,
  ref: string,
): Promise<PreviewFacts> {
  const read = (path: string) => host.readFileAt(project, ref, path);
  const brain = ProjectVerifyConfigSchema.safeParse(
    parseObject(await read("brain/factory.json")) ?? {},
  );
  const factoryJson = brain.success ? brain.data : undefined;
  const pkg = parseObject(await read("package.json"));
  const scripts =
    pkg && typeof pkg.scripts === "object" && pkg.scripts !== null && !Array.isArray(pkg.scripts)
      ? (pkg.scripts as Record<string, unknown>)
      : undefined;
  const packageJson = pkg ? (scripts ? { scripts } : {}) : undefined;
  const previewMd = (await read("PREVIEW.md"))?.slice(0, 2000);
  const exists = async (path: string) => (await read(path)) !== undefined;
  let packageManager: PackageManagerName = "npm";
  if (await exists("pnpm-lock.yaml")) packageManager = "pnpm";
  else if (await exists("yarn.lock")) packageManager = "yarn";
  else if ((await exists("bun.lockb")) || (await exists("bun.lock"))) packageManager = "bun";
  const hasLockfile = packageManager !== "npm" || (await exists("package-lock.json"));
  const hasDependencies = [pkg?.dependencies, pkg?.devDependencies, pkg?.optionalDependencies].some(
    (deps) => typeof deps === "object" && deps !== null && Object.keys(deps).length > 0,
  );
  const commands = resolvePreviewCommands({
    ...(factoryJson ? { factoryJson } : {}),
    ...(packageJson ? { packageJson } : {}),
    packageManager,
    hasLockfile,
    hasPreviewMd: previewMd !== undefined,
    hasDependencies,
  });
  return {
    ...(factoryJson ? { factoryJson } : {}),
    ...(packageJson ? { packageJson } : {}),
    ...(previewMd !== undefined ? { previewMd } : {}),
    packageManager,
    hasLockfile,
    commands,
  };
}
