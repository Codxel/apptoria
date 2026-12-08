import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import {
  type BrowserCandidate,
  CLAUDE_ENGINE,
  FAKE_ENGINE,
  findBrowsers,
  MIN_GIT_FOR_HOOKS,
  noBrowserReason,
  parseGitVersion,
  planGateHooks,
  SqliteProjectRegistry,
} from "@apptoria/adapters";
import {
  type FactoryConfig,
  learningSettings,
  loadRuntimeEnv,
  type Project,
  type RunnerInfo,
  type RuntimeEnv,
} from "@apptoria/core";
import { riskSettings } from "@apptoria/orchestrator";
import {
  defaultFactoryBrainDir,
  describeEngines,
  engineOverride,
  gateHookSettings,
} from "./compose.js";
import { claudeBinary } from "./engine-binary.js";
import { apiKeyLine, engineReport, providersInUse } from "./engine-report.js";
import { commandPrefix } from "./hints.js";
import { GATE_HOOK_STATE_TEXT } from "./hooks-command.js";
import type { Io } from "./io.js";
import { listStacks, templatesDir } from "./new-command.js";
import { buildId, liveRunner } from "./runner-process.js";
import { parse } from "./task-command.js";

/** What `doctor` looks at outside the factory's own files, injectable for tests. */
export type DoctorProbes = {
  /** Path of the engine binary of a provider in `ENGINE_BINARIES`, undefined when missing. */
  engineBinary(provider: string): string | undefined;
  /** `git --version` output, or undefined when git is not on the path. */
  git(): string | undefined;
  /** Whether the optional screenshot driver `playwright-core` is installed. */
  playwrightCore(): boolean;
  /** The first browser the screenshot capturer would launch, undefined when none is present. */
  browser(input: { browsersDir: string; channel?: string }): BrowserCandidate | undefined;
  /** The live runner, undefined when none runs. */
  runner(env: RuntimeEnv): Promise<RunnerInfo | undefined>;
  /** The registered products, for their merge hooks. */
  projects(env: RuntimeEnv): Promise<Project[]>;
};

/** Whether `git --version` output names at least `min` (major, minor). */
export function gitAtLeast(output: string, min: [number, number]): boolean {
  const match = /(\d+)\.(\d+)/.exec(output);
  if (!match) return true;
  const [major, minor] = [Number(match[1]), Number(match[2])];
  return major > min[0] || (major === min[0] && minor >= min[1]);
}

/** A UNC path, such as `\\\\server\\share` or `//server/share`: WAL needs a local disk (design 6.3). */
export function isNetworkPath(path: string): boolean {
  return /^(\\\\|\/\/)[^\\/]/.test(path);
}

function targetWritable(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    accessSync(dir, constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/** Providers whose engine runs a platform binary that ships as an optional dependency. */
export const ENGINE_BINARIES: ReadonlySet<string> = new Set([CLAUDE_ENGINE.provider]);

export const defaultProbes: DoctorProbes = {
  engineBinary: (provider) => (provider === CLAUDE_ENGINE.provider ? claudeBinary() : undefined),
  git: () => {
    try {
      return execFileSync("git", ["--version"], { encoding: "utf8", windowsHide: true }).trim();
    } catch {
      return undefined;
    }
  },
  playwrightCore: () => {
    try {
      createRequire(import.meta.resolve("@apptoria/adapters")).resolve("playwright-core");
      return true;
    } catch {
      return false;
    }
  },
  browser: (input) => findBrowsers(input)[0],
  runner: (env) => liveRunner(env),
  projects: async (env) => {
    if (!existsSync(env.dbPath)) return [];
    const registry = new SqliteProjectRegistry({ path: env.dbPath });
    try {
      return await registry.list(env.tenantId);
    } finally {
      await registry.close();
    }
  },
};

/** `Automatic merge: on`, or off and which switch turned it off (milestone 4 design 3.5). */
export function autoMergeLine(env: Pick<RuntimeEnv, "autoMergeOff">, config?: FactoryConfig) {
  if (env.autoMergeOff) return "Automatic merge: off in this session (APPTORIA_AUTO_MERGE)";
  if (config && !riskSettings(config).autoMerge) {
    return "Automatic merge: off (risk.autoMerge: false in the config)";
  }
  return "Automatic merge: on (low risk, up to date, after the reviews; a product or a task can turn it off)";
}

/**
 * `Learning: on` or off and why, and whether brain changes apply on their own and why not
 * (milestone 5 design 6.5 step 1 and 7.3). A product's own `learning` block can still turn
 * either off for that product.
 */
export function learningLines(
  env: Pick<RuntimeEnv, "learningOff" | "autoMergeOff">,
  config?: FactoryConfig,
): string[] {
  const settings = learningSettings(config);
  const off = !settings.enabled
    ? "off (learning.enabled: false in the config)"
    : env.learningOff
      ? "off in this session (APPTORIA_LEARNING)"
      : undefined;
  const autoOff =
    off !== undefined
      ? "learning is off"
      : !settings.autoApply
        ? "learning.autoApply: false in the config"
        : env.autoMergeOff
          ? "automatic merge is off in this session (APPTORIA_AUTO_MERGE)"
          : config && !riskSettings(config).autoMerge
            ? "risk.autoMerge: false in the config"
            : undefined;
  return [
    `Learning: ${off ?? "on"}`,
    autoOff === undefined
      ? "Brain changes applied automatically: lessons and glossary terms (decisions and conventions wait for brain approve)"
      : `Brain changes applied automatically: none (${autoOff}); every entry waits for brain approve`,
  ];
}

/** Markdown files under a folder, counted recursively; 0 when it does not exist. */
function countEntries(dir: string): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) n += countEntries(join(dir, entry.name));
    else if (entry.isFile() && entry.name.endsWith(".md")) n += 1;
  }
  return n;
}

/** The stack profiles, the template folder, and the learned folder (milestone 5 section 11). */
async function brainLines(env: RuntimeEnv): Promise<string[]> {
  const brainDir = env.factoryBrainDir ?? defaultFactoryBrainDir();
  const lines: string[] = [];
  const templates = templatesDir(brainDir);
  if (!existsSync(templates)) {
    lines.push(
      `Stack profiles: none (${templates} is missing; apptoria new cannot start a product)`,
    );
  } else {
    const stacks = await listStacks(brainDir).catch(() => []);
    lines.push(
      stacks.length > 0
        ? `Stack profiles: ${stacks.map((s) => s.profile.id).join(", ")} (templates readable in ${templates})`
        : `Stack profiles: none readable in ${templates}`,
    );
  }
  const learned = join(env.home, "learned", "brain");
  const count = countEntries(learned);
  lines.push(
    existsSync(learned)
      ? `Learned brain: ${learned}, ${count} entr${count === 1 ? "y" : "ies"}`
      : `Learned brain: ${learned}, empty (factory-wide lessons go there after brain approve)`,
  );
  return lines;
}

/** One line per product: the state of its merge hooks (milestone 4 design 8.2). */
async function mergeHookLines(
  env: RuntimeEnv,
  config: FactoryConfig,
  io: Io,
  projects: Project[],
): Promise<string[]> {
  const settings = gateHookSettings(env, config, io);
  const lines: string[] = [];
  if (!settings.enabled) {
    lines.push("Merge hooks: automatic install off (risk.installHook: false)");
  }
  for (const project of projects) {
    try {
      const plan = await planGateHooks(project.location, {
        ...settings,
        tenantId: project.tenantId,
        projectId: project.projectId,
      });
      const detail = plan.detail ? `: ${plan.detail}` : "";
      lines.push(
        `Merge hooks (${project.projectId}): ${GATE_HOOK_STATE_TEXT[plan.state]}${detail}`,
      );
    } catch (error) {
      lines.push(
        `Merge hooks (${project.projectId}): cannot be checked: ${(error as Error).message}`,
      );
    }
  }
  return lines;
}

/**
 * `apptoria doctor`: key-free checks, no model call (design 8.7). Exit 0 when a real run can
 * start, 1 otherwise. Optional pieces (screenshots) are reported but never fail the check.
 */
export async function doctorCommand(
  argv: string[],
  io: Io,
  probes: DoctorProbes = defaultProbes,
): Promise<number> {
  parse(argv, {});
  const problems: string[] = [];
  const line = (text: string, problem = false) => {
    io.out(text);
    if (problem) problems.push(text);
  };

  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  line(`Factory data: ${env.home}  (tenant ${env.tenantId})`);
  const override = engineOverride(env);
  const catalog = describeEngines(env, io);
  const report = await engineReport(env, catalog);
  if (report.config) line("Config: loaded");
  for (const text of report.lines) line(text, true);
  if (report.config && report.lines.length === 0) line("Engines: every machine has an engine");

  const providers = report.config ? providersInUse(report.config) : catalog.providers();
  const descriptors = new Map<string, NonNullable<ReturnType<typeof catalog.describe>>>();
  for (const provider of providers) {
    const descriptor = catalog.describe(provider);
    if (descriptor) descriptors.set(descriptor.provider, descriptor);
  }
  for (const descriptor of descriptors.values()) {
    const variable = descriptor.keyVariable;
    const key = variable ? io.env[variable]?.trim() : undefined;
    const bad =
      variable !== undefined &&
      (!key || (descriptor.keyLooksValid !== undefined && !descriptor.keyLooksValid(key)));
    line(apiKeyLine(descriptor, io), bad);
  }
  for (const descriptor of descriptors.values()) {
    if (!ENGINE_BINARIES.has(descriptor.provider)) continue;
    const binary = probes.engineBinary(descriptor.provider);
    if (binary === undefined) {
      line(
        `Engine binary (${descriptor.provider}): missing for ${process.platform}-${process.arch}; run corepack pnpm install in the factory folder (optional dependencies must not be skipped)`,
        true,
      );
    } else {
      line(`Engine binary (${descriptor.provider}): found`);
    }
  }
  if (override === FAKE_ENGINE.provider) {
    if (!env.fakeScriptPath) {
      line("Fake runner: APPTORIA_FAKE_SCRIPT is not set", true);
    } else if (!existsSync(env.fakeScriptPath)) {
      line(`Fake runner: script ${env.fakeScriptPath} not found`, true);
    } else {
      const rest = env.fakeFallthrough ? ", then the real engines (fall-through)" : "";
      line(`Fake runner: script ${env.fakeScriptPath}${rest}`);
    }
  }

  const git = probes.git();
  line(
    git ? `git: ${git}` : "git: not found on the path (install Git and reopen the terminal)",
    !git,
  );
  if (git && !gitAtLeast(git, [2, 31])) {
    line("git: 2.31 or later is needed to publish with a token; update Git");
  }
  const gitVersion = git ? parseGitVersion(git) : undefined;
  if (gitVersion && !gitAtLeast(git ?? "", [MIN_GIT_FOR_HOOKS[0], MIN_GIT_FOR_HOOKS[1]])) {
    line(
      `git: ${MIN_GIT_FOR_HOOKS.join(".")} or later is needed for the merge hooks; update Git (the factory still checks the risk gate before its own merges)`,
    );
  }

  line(autoMergeLine(env, report.config));
  for (const text of learningLines(env, report.config)) line(text);
  for (const text of await brainLines(env)) line(text);
  if (report.config) {
    const projects = await probes.projects(env).catch(() => []);
    for (const text of await mergeHookLines(env, report.config, io, projects)) line(text);
    if (projects.length > 0) {
      line(`Merge hooks: details and fixes with: ${commandPrefix(io.env)} hooks status`);
    }
  }

  const runner = await probes.runner(env);
  const prefix = commandPrefix(io.env);
  if (!runner) {
    line(`Runner: not running. Start it with: ${prefix} runner start`);
  } else {
    const build = buildId(io.factoryRoot);
    line(`Runner: running (pid ${runner.pid}, build ${runner.build})`);
    if (runner.build !== build) {
      line(`Runner: it runs an older build than ${build}. Restart it: ${prefix} runner restart`);
    }
  }
  if (env.backupTargetDir) {
    line(
      targetWritable(env.backupTargetDir)
        ? `Backup target: ${env.backupTargetDir} (exists, writable)`
        : `Backup target: ${env.backupTargetDir} is missing or not writable (APPTORIA_BACKUP_DIR); backups stay local until it is`,
    );
  } else {
    line(`Backup target: not set (APPTORIA_BACKUP_DIR); backups stay in ${env.backupsDir}`);
  }
  if (isNetworkPath(env.home)) {
    line(
      `Factory data: ${env.home} is on a network path; the database needs a local disk. Set APPTORIA_HOME to a local folder`,
    );
  }

  if (probes.playwrightCore()) {
    line("playwright-core: present");
    const browser = probes.browser({
      browsersDir: env.browsersDir,
      ...(env.browserChannel ? { channel: env.browserChannel } : {}),
    });
    if (browser) {
      line(`Browser: ${browser.label}${browser.path ? ` at ${browser.path}` : ""}`);
    } else {
      line(`Browser: none, UI reviews are code-only: ${noBrowserReason(env.browsersDir)}`);
    }
  } else {
    line("playwright-core: not installed (no screenshots; UI reviews are code-only)");
    line("Browser: none (needs playwright-core)");
  }

  if (problems.length === 0) {
    io.out("Ready: a real run can start.");
    return 0;
  }
  io.out(`Not ready: ${problems.length} problem(s) above.`);
  return 1;
}
