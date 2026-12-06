import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ClaudeAgentRunner,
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
  AgentRunner,
  AgentRunRequest,
  AgentRunResult,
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
export class ResumableScriptRunner implements AgentRunner {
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

export function createAgentRunner(env: RuntimeEnv, io: Io, runLog: RunLog): AgentRunner {
  if (env.agentRunner === "fake") {
    if (!env.fakeScriptPath) {
      throw new Error("APPTORIA_AGENT_RUNNER=fake needs APPTORIA_FAKE_SCRIPT=<path to a script>");
    }
    return ResumableScriptRunner.fromFile(env.fakeScriptPath, runLog);
  }
  // The key is read from the environment at call time, never from a file.
  return new ClaudeAgentRunner({
    env: io.env,
    configDir: env.agentConfigDir,
    tempDir: env.tempDir,
  });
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
  const agents = createAgentRunner(env, io, runLog);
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
