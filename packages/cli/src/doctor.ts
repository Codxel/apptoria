import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import {
  type BrowserCandidate,
  CLAUDE_ENGINE,
  FAKE_ENGINE,
  findBrowsers,
  noBrowserReason,
} from "@apptoria/adapters";
import { loadRuntimeEnv, type RunnerInfo, type RuntimeEnv } from "@apptoria/core";
import { describeEngines, engineOverride } from "./compose.js";
import { claudeBinary } from "./engine-binary.js";
import { apiKeyLine, engineReport, providersInUse } from "./engine-report.js";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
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
};

/**
 * `factory doctor`: key-free checks, no model call (design 8.7). Exit 0 when a real run can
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
