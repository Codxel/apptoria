import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, readdirSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, join } from "node:path";
import {
  accepts,
  type BrowserCandidate,
  browserCommand,
  CLAUDE_ENGINE,
  FAKE_ENGINE,
  FsRunLog,
  findBrowsers,
  isPortFree,
  LocalGitProjectHost,
  localLiveness,
  MIN_GIT_FOR_HOOKS,
  noBrowserReason,
  parseGitVersion,
  planGateHooks,
  SqliteFileClaimStore,
  SqlitePreviewStore,
  SqliteProjectRegistry,
  SqliteTaskStore,
} from "@apptoria/adapters";
import {
  CommitAuthorSchema,
  DEFAULT_SHARED_STACK,
  type FactoryConfig,
  learningSettings,
  leaseIsDead,
  loadRuntimeEnv,
  type PreviewRow,
  type Project,
  type ProjectVerifyConfig,
  ProjectVerifyConfigSchema,
  previewSettings,
  type RunnerInfo,
  RunStateSchema,
  type RuntimeEnv,
  resolveCommitAuthor,
  resolveSharedFiles,
  syncSettings,
  TERMINAL_STATES,
  turnSettings,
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
  /** Whether a port of this machine can be bound (milestone 6 design 11.2). */
  portFree?(port: number): Promise<boolean>;
  /** Whether something answers on `127.0.0.1:<port>`. */
  portAnswers?(port: number): Promise<boolean>;
  /** Whether a command is on the path. */
  commandFound?(file: string): boolean;
  /** The preview rows of the tenant. */
  previews?(env: RuntimeEnv): Promise<PreviewRow[]>;
  /** What the file turns and the sync look at per product (milestone 7 design 9.2). */
  turns?(env: RuntimeEnv): Promise<TurnFacts>;
};

/** The facts behind the turn lines of `apptoria doctor`. */
export type TurnFacts = {
  products: {
    projectId: string;
    /** The `stack` key of `brain/factory.json` at the default branch tip. */
    stack?: string;
    /** The shared files in use, by path. */
    shared: string[];
    /** Shared files the product lists that do not exist at the default branch tip. */
    missing: string[];
    /** `brain/factory.json` could not be read. */
    problem?: string;
    /** `files.turns` or `files.sync` set to false by the product. */
    turnsOff?: boolean;
    syncOff?: boolean;
  }[];
  /** Open claims whose task is finished (the next runner tick releases them). */
  staleClaims: string[];
  /** Task worktrees with a merge in progress and no live run. */
  mergesInProgress: string[];
};

/**
 * `Turns: on` and `Sync: on`, or off and which switch turned them off (milestone 7 design 9.2).
 * A product's own `files.turns` or `files.sync` can still turn either off for that product.
 */
export function turnSwitchLines(
  env: Pick<RuntimeEnv, "turnsOff" | "syncOff">,
  config?: FactoryConfig,
): string[] {
  const turns = turnSettings(config ?? {});
  const sync = syncSettings(config ?? {});
  const turnsOff = !turns.enabled
    ? "off (turns.enabled: false in the config)"
    : env.turnsOff
      ? "off in this session (APPTORIA_TURNS)"
      : undefined;
  const syncOff = !sync.enabled
    ? "off (sync.enabled: false in the config)"
    : env.syncOff
      ? "off in this session (APPTORIA_SYNC)"
      : undefined;
  return [
    turnsOff
      ? `Turns: ${turnsOff}; every approved plan builds at once`
      : "Turns: on (tasks of one product whose plans name the same files take turns; a waiting task uses no slot)",
    syncOff
      ? `Sync: ${syncOff}; a change whose default branch moved waits for approve`
      : `Sync: on (a change whose default branch moved is synced before it merges, at most ${sync.maxPerTask} times per task)`,
  ];
}

/** The per-product turn lines of `apptoria doctor` from the facts. */
export function turnProductLines(facts: TurnFacts, prefix: string): string[] {
  const lines: string[] = [];
  for (const p of facts.products) {
    const stack = p.stack
      ? `stack ${p.stack}`
      : `no stack key (the ${DEFAULT_SHARED_STACK} defaults apply)`;
    const off = [p.turnsOff ? "turns off" : "", p.syncOff ? "sync off" : ""].filter(Boolean);
    lines.push(
      `Shared files (${p.projectId}): ${p.shared.length > 0 ? p.shared.join(", ") : "none"}; ${stack}${off.length > 0 ? `; ${off.join(", ")} for this product` : ""}`,
    );
    if (p.problem) {
      lines.push(
        `Shared files (${p.projectId}): brain/factory.json cannot be read (${p.problem}); the turn check and the sync use the defaults`,
      );
    }
    for (const path of p.missing) {
      lines.push(
        `Shared files (${p.projectId}): ${path} is listed in brain/factory.json but does not exist on the default branch`,
      );
    }
  }
  if (facts.staleClaims.length > 0) {
    lines.push(
      `File turns: ${facts.staleClaims.length} open claim${facts.staleClaims.length === 1 ? "" : "s"} of finished tasks (${facts.staleClaims.join(", ")}); the runner releases them: ${prefix} runner start`,
    );
  }
  for (const id of facts.mergesInProgress) {
    lines.push(
      `Sync: ${id} has a merge in progress in its worktree and no live run; continue it: ${prefix} resume ${id}`,
    );
  }
  return lines;
}

/** Gathers the turn facts from the database and the product repos. Never throws. */
async function readTurnFacts(env: RuntimeEnv): Promise<TurnFacts> {
  const facts: TurnFacts = { products: [], staleClaims: [], mergesInProgress: [] };
  if (!existsSync(env.dbPath)) return facts;
  const registry = new SqliteProjectRegistry({ path: env.dbPath });
  const claims = new SqliteFileClaimStore({ path: env.dbPath });
  const store = new SqliteTaskStore({ path: env.dbPath });
  const host = new LocalGitProjectHost({
    worktreesDir: env.worktreesDir,
    noHooksDir: join(env.tempDir, "no-hooks"),
  });
  try {
    for (const project of await registry.list(env.tenantId)) {
      try {
        const { headSha } = await host.inspect(project);
        const text = await host.readFileAt(project, headSha, "brain/factory.json");
        let product: ProjectVerifyConfig = {};
        let problem: string | undefined;
        if (text !== undefined) {
          try {
            const parsed = ProjectVerifyConfigSchema.safeParse(JSON.parse(text));
            if (parsed.success) product = parsed.data;
            else problem = parsed.error.issues[0]?.message ?? "invalid";
          } catch (error) {
            problem = `not valid JSON (${(error as Error).message})`;
          }
        }
        const missing: string[] = [];
        for (const entry of product.files?.shared ?? []) {
          if ((await host.readFileAt(project, headSha, entry.path)) === undefined) {
            missing.push(entry.path);
          }
        }
        facts.products.push({
          projectId: project.projectId,
          ...(product.stack ? { stack: product.stack } : {}),
          shared: resolveSharedFiles(product).map((r) => r.path),
          missing,
          ...(problem ? { problem } : {}),
          ...(product.files?.turns === false ? { turnsOff: true } : {}),
          ...(product.files?.sync === false ? { syncOff: true } : {}),
        });
      } catch {
        // A product whose repo cannot be read is reported by the merge hook lines.
      }
    }
    for (const claim of await claims.list(env.tenantId)) {
      const record = await store.get(env.tenantId, claim.taskId);
      if (!record || ["merged", "learning", "done", "cancelled"].includes(record.state)) {
        facts.staleClaims.push(claim.taskId);
      }
    }
    const leased = new Set(
      (await store.liveLeases(env.tenantId))
        .filter((l) => !leaseIsDead(l, localLiveness()))
        .map((l) => l.taskId),
    );
    const runLog = new FsRunLog({ runsDir: env.runsDir });
    for (const record of await store.list(env.tenantId)) {
      if (TERMINAL_STATES.has(record.state) || leased.has(record.task.id)) continue;
      const run = RunStateSchema.safeParse(
        await runLog
          .readJson({ tenantId: env.tenantId, taskId: record.task.id }, "run.json")
          .catch(() => undefined),
      );
      const ws = run.success ? run.data.workspace : undefined;
      if (!ws || !existsSync(ws.path)) continue;
      if ((await host.mergeState(ws).catch(() => undefined))?.inProgress) {
        facts.mergesInProgress.push(record.task.id);
      }
    }
  } catch {
    // Best effort: doctor never fails on these lines.
  } finally {
    await registry.close();
    await claims.close();
    await store.close();
  }
  return facts;
}

/** Whether `file` is an executable on the path (with the Windows extensions there). */
export function onPath(
  file: string,
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter((d) => d !== "");
  const exts =
    platform === "win32"
      ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").map((e) => e.toLowerCase())]
      : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        if (statSync(join(dir, `${file}${ext}`)).isFile()) return true;
      } catch {
        // Not in this folder.
      }
    }
  }
  return false;
}

/** The name the Operator knows for the browser command: `start` on Windows. */
export function browserCommandName(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "start" : browserCommand("<url>", platform).file;
}

/**
 * The preview lines of `apptoria doctor` (milestone 6 design 11.2): on or off and why, the port
 * range and its first free port, the limit, the browser command, previews waiting for cleanup,
 * and ports of the range that answer while no runner runs. Never a problem: previews are optional.
 */
export async function previewLines(input: {
  env: Pick<RuntimeEnv, "previewsOff">;
  config?: FactoryConfig;
  runnerLive: boolean;
  rows: PreviewRow[];
  portFree: (port: number) => Promise<boolean>;
  portAnswers: (port: number) => Promise<boolean>;
  commandFound: (file: string) => boolean;
  ioEnv: Record<string, string | undefined>;
  prefix: string;
}): Promise<string[]> {
  const settings = previewSettings(input.config);
  const [from, to] = settings.portRange;
  const lines: string[] = [];
  const off = !settings.enabled
    ? "off (previews.enabled: false in the config)"
    : input.env.previewsOff
      ? "off in this session (APPTORIA_PREVIEWS)"
      : undefined;
  if (off) {
    lines.push(`Previews: ${off}`);
  } else {
    let firstFree: number | undefined;
    for (let port = from; port <= to && firstFree === undefined; port++) {
      if (await input.portFree(port)) firstFree = port;
    }
    lines.push(
      `Previews: on, ports ${from}-${to} (${firstFree !== undefined ? `first free ${firstFree}` : "none free"}), at most ${settings.maxRunning} running, served by the background runner on localhost`,
    );
  }
  const command = browserCommand("<url>").file;
  const found = process.platform === "win32" || input.commandFound(command);
  lines.push(
    `Preview browser command: ${browserCommandName()} (${found ? "found" : `${command} not found; apptoria preview --open prints the URL to open by hand`})`,
  );
  if (!input.runnerLive) {
    const cleanup = input.rows.filter((r) => r.desired === "removed" && r.status !== "removed");
    if (cleanup.length > 0) {
      lines.push(
        `Previews waiting for cleanup: ${cleanup.length} (removed when the runner starts: ${input.prefix} runner start)`,
      );
    }
    const ports: number[] = [];
    const checks: Promise<void>[] = [];
    for (let port = from; port <= to; port++) {
      checks.push(
        input.portAnswers(port).then((answers) => {
          if (answers) ports.push(port);
        }),
      );
    }
    await Promise.all(checks);
    if (ports.length > 0) {
      ports.sort((a, b) => a - b);
      lines.push(
        `Preview ports that answer with no runner: ${ports.join(", ")} (a runner that was killed may have left them; the next runner start stops its own, or another program uses them)`,
      );
    }
  }
  for (const name of [
    "HTTPS_PROXY",
    "HTTP_PROXY",
    "ALL_PROXY",
    "https_proxy",
    "http_proxy",
    "all_proxy",
  ]) {
    const value = input.ioEnv[name];
    if (value && /:\/\/[^/@\s]+@/.test(value)) {
      lines.push(
        `Proxy: ${name} holds a user name; previews and verification pass it on to the product's commands`,
      );
      break;
    }
  }
  return lines;
}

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
  portFree: (port) => isPortFree(port),
  portAnswers: (port) => accepts("127.0.0.1", port, 300),
  commandFound: (file) => onPath(file),
  turns: (env) => readTurnFacts(env),
  previews: async (env) => {
    if (!existsSync(env.dbPath)) return [];
    const store = new SqlitePreviewStore({ path: env.dbPath });
    try {
      return await store.list(env.tenantId);
    } finally {
      await store.close();
    }
  },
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
  const medium =
    config && !riskSettings(config).boundedMediumAutoMerge
      ? "medium risk never merges on its own (risk.boundedMediumAutoMerge: false)"
      : "bounded medium risk too";
  return `Automatic merge: on (low risk, ${medium}, up to date, after the reviews; a product or a task can turn it off)`;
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

const AUTHOR_SOURCE_TEXT = {
  product: "brain/factory.json commitAuthor",
  config: "product.commitAuthor in the factory config",
  repo: "the product repo's git identity",
  default: "the default; set product.commitAuthor in the factory config to choose one",
} as const;

/**
 * The neutral commit author of each product (milestone 8 item 25): who signs the commits the
 * factory and the builder make there, and where it comes from. Read-only.
 */
export async function commitAuthorLines(
  env: Pick<RuntimeEnv, "worktreesDir">,
  config: FactoryConfig,
  projects: Project[],
): Promise<string[]> {
  if (projects.length === 0) return [];
  const host = new LocalGitProjectHost({ worktreesDir: env.worktreesDir });
  const configured = CommitAuthorSchema.safeParse(config.product?.commitAuthor);
  const lines: string[] = [];
  for (const project of projects) {
    // A product without a commit yet has no brain/factory.json to read: that part is skipped.
    let product: ProjectVerifyConfig["commitAuthor"];
    try {
      const { headSha } = await host.inspect(project);
      const text = await host.readFileAt(project, headSha, "brain/factory.json");
      const parsed =
        text === undefined ? undefined : ProjectVerifyConfigSchema.safeParse(JSON.parse(text));
      product = parsed?.success ? parsed.data.commitAuthor : undefined;
    } catch {
      product = undefined;
    }
    try {
      const repo = CommitAuthorSchema.safeParse(await host.repoIdentity(project));
      const { author, source } = resolveCommitAuthor({
        product,
        config: configured.success ? configured.data : undefined,
        repo: repo.success ? repo.data : undefined,
      });
      lines.push(
        `Commit author (${project.projectId}): ${author.name} <${author.email}> (${AUTHOR_SOURCE_TEXT[source]})`,
      );
    } catch (error) {
      lines.push(
        `Commit author (${project.projectId}): cannot be read: ${(error as Error).message}`,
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
  for (const text of turnSwitchLines(env, report.config)) line(text);
  if (report.config) {
    const facts = await (probes.turns ?? defaultProbes.turns ?? readTurnFacts)(env).catch(
      () => undefined,
    );
    if (facts) for (const text of turnProductLines(facts, commandPrefix(io.env))) line(text);
  }
  for (const text of await brainLines(env)) line(text);
  if (report.config) {
    const projects = await probes.projects(env).catch(() => []);
    for (const text of await mergeHookLines(env, report.config, io, projects)) line(text);
    for (const text of await commitAuthorLines(env, report.config, projects)) line(text);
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
  for (const text of await previewLines({
    env,
    ...(report.config ? { config: report.config } : {}),
    runnerLive: runner !== undefined,
    rows: await (probes.previews ?? defaultProbes.previews ?? (async () => []))(env).catch(
      () => [],
    ),
    portFree: probes.portFree ?? (async () => true),
    portAnswers: probes.portAnswers ?? (async () => false),
    commandFound: probes.commandFound ?? (() => true),
    ioEnv: io.env,
    prefix,
  })) {
    line(text);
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
