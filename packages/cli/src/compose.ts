import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_ENGINE,
  ClaudeAgentRunner,
  EngineRegistry,
  FAKE_ENGINE,
  FakeAgentRunner,
  FallthroughRunner,
  FileBrainReader,
  FsLearnedBrain,
  FsProjectLocks,
  FsRunLog,
  LocalCommandRunner,
  LocalGitProjectHost,
  type LocalGitProjectHostOptions,
  NoScreenshotCapturer,
  PlaywrightScreenshotCapturer,
  type ScriptedSteps,
  SqliteBrainEntryIndex,
  SqliteCostLedger,
  SqliteFailureStore,
  SqliteFileClaimStore,
  SqliteIntakeLedger,
  SqlitePreviewStore,
  SqliteProjectRegistry,
  SqliteRunnerRegistry,
  SqliteTaskStore,
  secretNeedles,
  TerminalNotifier,
  TerminalRequesterChannel,
} from "@apptoria/adapters";
import { createBrainToolServer } from "@apptoria/brain-mcp";
import type {
  AgentEngine,
  AgentRunRequest,
  AgentRunResult,
  EngineCatalog,
  EngineDescriptor,
  FactoryConfig,
  Notifier,
  RunLog,
  RuntimeEnv,
  ScreenshotCapturer,
} from "@apptoria/core";
import {
  createOrchestrator,
  type Orchestrator,
  readMetas,
  riskSettings,
} from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import { type Io, lineWriter } from "./io.js";
import { cliEntry, isRunnerDead } from "./runner-process.js";

/** The repo's `brain/` folder, relative to this file once built (same scheme as the config). */
const DEFAULT_FACTORY_BRAIN_URL = new URL("../../../brain/", import.meta.url);

export function defaultFactoryBrainDir(): string {
  return fileURLToPath(DEFAULT_FACTORY_BRAIN_URL);
}

export type Composed = {
  orchestrator: Orchestrator;
  store: SqliteTaskStore;
  projects: SqliteProjectRegistry;
  host: LocalGitProjectHost;
  runLog: FsRunLog;
  /** The runner registry, to find a live runner to hand a run to (design 6.2). */
  runners: SqliteRunnerRegistry;
  /** The spend ledger (design section 8). */
  ledger: SqliteCostLedger;
  /** Live state of local previews (milestone 6 design 6.2). */
  previews: SqlitePreviewStore;
  /** Who holds which files of a product (milestone 7 design 8.1). */
  claims: SqliteFileClaimStore;
  env: RuntimeEnv;
  config: FactoryConfig;
  close(): Promise<void>;
};

/**
 * Fake runner over a JSON script that survives `apptoria resume`: each script list starts after
 * the entries earlier processes already used for this task, counted from the task's step metas
 * (every agent call leaves exactly one). Lists are kept per task, so one process can run several
 * fake tasks, each from the start of the script.
 */
export class ResumableScriptRunner implements AgentEngine, EngineCatalog, ScriptedSteps {
  readonly descriptor = FAKE_ENGINE;
  private readonly lists = new Map<string, { runner: FakeAgentRunner; left: number }>();

  constructor(
    private readonly script: Record<string, unknown[]>,
    private readonly runLog: RunLog,
  ) {}

  static fromFile(path: string, runLog: RunLog): ResumableScriptRunner {
    // Validates the script format (throws with a clear message).
    FakeAgentRunner.fromScriptFile(path);
    const script = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown[]>;
    return new ResumableScriptRunner(script, runLog);
  }

  describe(_provider: string): EngineDescriptor {
    return FAKE_ENGINE;
  }

  providers(): string[] {
    return [FAKE_ENGINE.provider];
  }

  /** Whether the script still has an unused entry for this request's key (fall-through, 6.5). */
  async hasStep(request: AgentRunRequest): Promise<boolean> {
    const list = await this.list(request);
    return list !== undefined && list.left > 0;
  }

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const list = await this.list(request);
    if (!list) throw new Error(`The fake runner script has no "${scriptKey(request)}" list`);
    list.left -= 1;
    return list.runner.run(request);
  }

  private async list(request: AgentRunRequest) {
    const key = scriptKey(request);
    const taskKey = `${request.tenantId}/${request.taskId}/${key}`;
    let list = this.lists.get(taskKey);
    if (!list) {
      const steps = this.script[key];
      if (!Array.isArray(steps)) return undefined;
      const metas = await readMetas(this.runLog, {
        tenantId: request.tenantId,
        taskId: request.taskId,
      });
      const used = metas.filter(
        (m) => m.machine === request.machine && m.mode === request.mode,
      ).length;
      const left = steps.slice(used);
      list = { runner: FakeAgentRunner.fromScript({ [key]: left }), left: left.length };
      this.lists.set(taskKey, list);
    }
    return list;
  }
}

function scriptKey(request: AgentRunRequest): string {
  return request.mode ? `${request.machine}:${request.mode}` : request.machine;
}

/** Engines this build can run, by provider. Adding a provider means adding its engine here. */
export const REGISTERED_PROVIDERS: readonly string[] = [CLAUDE_ENGINE.provider];

/**
 * Reads `APPTORIA_AGENT_RUNNER` (design 4.1): unset means each machine runs on the provider in its
 * config; a registered provider forces every machine onto that engine; `fake` forces the scripted
 * engine. `claude` is accepted as an alias of `anthropic` so milestone 1 settings keep working.
 */
export function engineOverride(env: Pick<RuntimeEnv, "agentRunner">): string | undefined {
  const value = env.agentRunner;
  if (value === undefined) return undefined;
  const name = value === "claude" ? CLAUDE_ENGINE.provider : value;
  const allowed = [...REGISTERED_PROVIDERS, FAKE_ENGINE.provider];
  if (!allowed.includes(name)) {
    throw new Error(`APPTORIA_AGENT_RUNNER must be one of: ${allowed.join(", ")} (got "${value}")`);
  }
  return name;
}

function realEngines(env: RuntimeEnv, io: Io): AgentEngine[] {
  // The key is read from the environment at call time, never from a file.
  return [
    new ClaudeAgentRunner({ env: io.env, configDir: env.agentConfigDir, tempDir: env.tempDir }),
  ];
}

function registry(engines: AgentEngine[], override: string | undefined, fake: () => AgentEngine) {
  if (override === undefined) return new EngineRegistry(engines);
  const forced =
    override === FAKE_ENGINE.provider
      ? fake()
      : engines.find((e) => e.descriptor.provider === override);
  if (!forced) throw new Error(`No engine is registered for provider "${override}"`);
  return new EngineRegistry(engines, { override: forced });
}

/** Whether the fake engine runs with fall-through to the real engines (design 6.5). */
function fallsThrough(env: RuntimeEnv, override: string | undefined): boolean {
  return override === FAKE_ENGINE.provider && env.fakeFallthrough;
}

/** The engine catalog the orchestrator runs every agent through. */
export function createEngineCatalog(env: RuntimeEnv, io: Io, runLog: RunLog): EngineCatalog {
  const override = engineOverride(env);
  const script = () => {
    if (!env.fakeScriptPath) {
      throw new Error("APPTORIA_AGENT_RUNNER=fake needs APPTORIA_FAKE_SCRIPT=<path to a script>");
    }
    return ResumableScriptRunner.fromFile(env.fakeScriptPath, runLog);
  };
  if (fallsThrough(env, override)) {
    return new FallthroughRunner(script(), new EngineRegistry(realEngines(env, io)));
  }
  return registry(realEngines(env, io), override, script);
}

/**
 * The same catalog for commands that only describe engines (`status`, `config`, `doctor`): no
 * script is read and no engine is run. With fall-through the real engines answer, as in a run.
 */
export function describeEngines(
  env: RuntimeEnv,
  io: Io,
): Pick<EngineCatalog, "describe" | "providers"> {
  const override = engineOverride(env);
  if (fallsThrough(env, override)) return new EngineRegistry(realEngines(env, io));
  return registry(realEngines(env, io), override, () => new FakeAgentRunner({ handlers: {} }));
}

/**
 * Screenshots for the ui and ux reviewers (design 6.4): `playwright-core` with the browsers and
 * temp folders under the factory home. A key-free fake run without fall-through never starts a
 * product server or a browser, so it gets the capturer that always skips.
 */
export function createScreenshotCapturer(env: RuntimeEnv): ScreenshotCapturer {
  const override = engineOverride(env);
  if (override === FAKE_ENGINE.provider && !env.fakeFallthrough) {
    return new NoScreenshotCapturer("screenshots are off in a fake run");
  }
  return new PlaywrightScreenshotCapturer({
    browsersDir: env.browsersDir,
    tempDir: env.tempDir,
    ...(env.browserChannel ? { channel: env.browserChannel } : {}),
  });
}

/**
 * What the merge hooks run (milestone 4 design 4.2): this node, the built CLI entry (the same
 * one the runner starts), the data folder, the database when `APPTORIA_DB_PATH` is set, and the
 * Operator's command prefix. Off with `risk.installHook: false`.
 */
export function gateHookSettings(
  env: RuntimeEnv,
  config: FactoryConfig,
  io: Pick<Io, "env" | "factoryRoot">,
): NonNullable<LocalGitProjectHostOptions["gateHook"]> {
  return {
    nodePath: process.execPath,
    cliEntry: cliEntry(io.factoryRoot),
    home: env.home,
    ...(io.env.APPTORIA_DB_PATH?.trim() ? { dbPath: env.dbPath } : {}),
    prefix: commandPrefix(io.env),
    enabled: riskSettings(config).installHook,
  };
}

/** Builds the orchestrator from the runtime environment (design section 2, `compose.ts`). */
export function compose(
  envIn: RuntimeEnv,
  config: FactoryConfig,
  io: Io,
  options: { interactive: boolean; notifier?: Notifier },
): Composed {
  const env: RuntimeEnv = {
    ...envIn,
    factoryBrainDir: envIn.factoryBrainDir ?? defaultFactoryBrainDir(),
  };
  const runLog = new FsRunLog({ runsDir: env.runsDir });
  const agents = createEngineCatalog(env, io, runLog);
  const output = io.stdout ?? lineWriter(io.out);
  const store = new SqliteTaskStore({ path: env.dbPath });
  const projects = new SqliteProjectRegistry({ path: env.dbPath });
  const runners = new SqliteRunnerRegistry({ path: env.dbPath });
  const ledger = new SqliteCostLedger({ path: env.dbPath });
  const failures = new SqliteFailureStore({ path: env.dbPath });
  const brainIndex = new SqliteBrainEntryIndex({ path: env.dbPath });
  const intake = new SqliteIntakeLedger({ path: env.dbPath });
  const previews = new SqlitePreviewStore({ path: env.dbPath });
  const claims = new SqliteFileClaimStore({ path: env.dbPath });
  const host = new LocalGitProjectHost({
    worktreesDir: env.worktreesDir,
    noHooksDir: join(env.tempDir, "no-hooks"),
    gateHook: gateHookSettings(env, config, io),
  });
  const orchestrator = createOrchestrator({
    store,
    projects,
    host,
    runLog,
    brain: new FileBrainReader(),
    agents,
    commands: new LocalCommandRunner(),
    channel: new TerminalRequesterChannel({
      input: io.stdin ?? process.stdin,
      output,
      interactive: options.interactive,
    }),
    notifier: options.notifier ?? new TerminalNotifier({ output }),
    config,
    env,
    brainTools: createBrainToolServer,
    screenshots: createScreenshotCapturer(env),
    ledger,
    queue: store,
    failures,
    brainIndex,
    locks: new FsProjectLocks({ dir: join(env.home, "locks") }),
    learned: new FsLearnedBrain(join(env.home, "learned")),
    // Phase 1 has no intake channel: the runner's intake job is not started (design 10).
    intakeChannels: [],
    intakeLedger: intake,
    intakeCursors: intake,
    secrets: secretNeedles(io.env),
    previews,
    // Previews are served only by a live background runner (milestone 6 design 6.6).
    runnerLive: async () => (await runners.live(env.tenantId, isRunnerDead)) !== undefined,
    claims,
  });
  return {
    orchestrator,
    store,
    projects,
    host,
    runLog,
    runners,
    ledger,
    previews,
    claims,
    env,
    config,
    close: async () => {
      await store.close();
      await projects.close();
      await runners.close();
      await ledger.close();
      await failures.close();
      await brainIndex.close();
      await intake.close();
      await previews.close();
      await claims.close();
    },
  };
}
