import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  CLAUDE_ENGINE,
  ClaudeAgentRunner,
  EngineRegistry,
  FAKE_ENGINE,
  FakeAgentRunner,
  FileBrainReader,
  FsRunLog,
  LocalCommandRunner,
  LocalGitProjectHost,
  SqliteProjectRegistry,
  SqliteTaskStore,
  TerminalNotifier,
  TerminalRequesterChannel,
} from "@apptoria/adapters";
import type {
  AgentEngine,
  AgentRunRequest,
  AgentRunResult,
  EngineCatalog,
  EngineDescriptor,
  FactoryConfig,
  RunLog,
  RuntimeEnv,
} from "@apptoria/core";
import { createOrchestrator, type Orchestrator, readMetas } from "@apptoria/orchestrator";
import { type Io, lineWriter } from "./io.js";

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
  env: RuntimeEnv;
  close(): Promise<void>;
};

/**
 * Fake runner over a JSON script that survives `factory resume`: each script list starts after
 * the entries earlier processes already used for this task, counted from the task's step metas
 * (every agent call leaves exactly one).
 */
export class ResumableScriptRunner implements AgentEngine, EngineCatalog {
  readonly descriptor = FAKE_ENGINE;
  private readonly runners = new Map<string, FakeAgentRunner>();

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

  async run(request: AgentRunRequest): Promise<AgentRunResult> {
    const key = request.mode ? `${request.machine}:${request.mode}` : request.machine;
    let runner = this.runners.get(key);
    if (!runner) {
      const steps = this.script[key];
      if (!Array.isArray(steps)) {
        throw new Error(`The fake runner script has no "${key}" list`);
      }
      const metas = await readMetas(this.runLog, {
        tenantId: request.tenantId,
        taskId: request.taskId,
      });
      const used = metas.filter(
        (m) => m.machine === request.machine && m.mode === request.mode,
      ).length;
      runner = FakeAgentRunner.fromScript({ [key]: steps.slice(used) });
      this.runners.set(key, runner);
    }
    return runner.run(request);
  }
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

/** The engine catalog the orchestrator runs every agent through. */
export function createEngineCatalog(env: RuntimeEnv, io: Io, runLog: RunLog): EngineCatalog {
  return registry(realEngines(env, io), engineOverride(env), () => {
    if (!env.fakeScriptPath) {
      throw new Error("APPTORIA_AGENT_RUNNER=fake needs APPTORIA_FAKE_SCRIPT=<path to a script>");
    }
    return ResumableScriptRunner.fromFile(env.fakeScriptPath, runLog);
  });
}

/**
 * The same catalog for commands that only describe engines (`status`, `config`): no script is read
 * and no engine is run.
 */
export function describeEngines(
  env: RuntimeEnv,
  io: Io,
): Pick<EngineCatalog, "describe" | "providers"> {
  return registry(
    realEngines(env, io),
    engineOverride(env),
    () => new FakeAgentRunner({ handlers: {} }),
  );
}

/** Builds the orchestrator from the runtime environment (design section 2, `compose.ts`). */
export function compose(
  envIn: RuntimeEnv,
  config: FactoryConfig,
  io: Io,
  options: { interactive: boolean },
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
  const host = new LocalGitProjectHost({ worktreesDir: env.worktreesDir });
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
    notifier: new TerminalNotifier({ output }),
    config,
    env,
  });
  return {
    orchestrator,
    store,
    projects,
    host,
    runLog,
    env,
    close: async () => {
      await store.close();
      await projects.close();
    },
  };
}
