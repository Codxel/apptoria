import { parseArgs } from "node:util";
import { FsRunLog, SqliteTaskStore } from "@apptoria/adapters";
import {
  CostSummarySchema,
  checkEngineAssignments,
  type EngineCatalog,
  type EngineDescriptor,
  type FactoryConfig,
  loadRuntimeEnv,
  MACHINES,
  RunStateSchema,
  type RuntimeEnv,
  type TaskRecord,
} from "@apptoria/core";
import { describeEngines } from "./compose.js";
import { defaultIo, type Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { renderStatus, type StatusDetails } from "./status.js";
import { cancelCommand, resumeCommand, taskCommand, UsageError } from "./task-command.js";

export type { Io } from "./io.js";

const VERSION = "0.1.0";

const HELP = `Usage: factory <command> [options]

Commands:
  task "<text>" --repo <path>   Create a task for a product repo and run it
      --kind feature|bugfix|chore|new_project   Task kind (default: from the text)
      --lang es|en                              Requester language (default: from the text)
      --project <id>                            Project id (default: the repo folder name)
      --budget <usd>                            Spend cap for the task (default from the config)
      --no-input                                Never prompt: park at questions or plan review
  resume T-NNNN                 Continue a task (answer questions, review the plan, retry)
      --instructions "<text>"                   Extra instructions for a blocked task (optional)
      --force                                   Retry after the same non-retryable failure twice
      --no-input                               Never prompt
  cancel T-NNNN                 Cancel a task; its worktree goes away, a branch with commits stays
  status                        Show every task and its state
  config                        Show the provider and model per machine, budgets, and limits
  help                          Show this help

Exit codes for task and resume: 0 parked or ready for review, 2 blocked, 3 cancelled.
Other commands: 0 success. Any command: 1 usage or internal error.

Environment:
  APPTORIA_HOME          Factory data folder (default .apptoria in this install)
  APPTORIA_DB_PATH       SQLite database (default <home>/factory.db)
  APPTORIA_PROJECTS_DIR  Product workspace (default <home>/projects)
  APPTORIA_TENANT_ID     Tenant for new tasks (default local)
  APPTORIA_OPERATOR      Recorded as requestedBy (default operator)
  APPTORIA_CONFIG        Path to a compiled factory config module
  APPTORIA_BRAIN_DIR     Factory brain folder (default the brain/ folder of this install)
  APPTORIA_AGENT_RUNNER  Unset: each machine uses the provider in the config. anthropic forces
                         every machine onto that engine (claude is an alias); fake runs a
                         key-free dry run
  APPTORIA_FAKE_SCRIPT   Script for the fake runner (see examples/fake-run)

One key variable per provider in use (environment or .env in this folder):
  ANTHROPIC_API_KEY      Claude Console API key with a spend limit (provider anthropic)`;

/** Says whether an engine's key is set and where it came from, never its value. */
export function apiKeyLine(descriptor: EngineDescriptor, io: Io): string {
  const variable = descriptor.keyVariable;
  if (variable === undefined) {
    return descriptor.provider === "fake"
      ? "API key: not needed (fake runner)"
      : `API key: not needed (${descriptor.provider} engine)`;
  }
  const key = io.env[variable]?.trim();
  if (!key) return `API key: ${variable} missing (add it to .env in the factory folder)`;
  const source = io.envFromFile?.has(variable) ? ".env file" : "environment";
  // Shape check only. The value itself is never printed.
  if (descriptor.keyLooksValid && !descriptor.keyLooksValid(key)) {
    return `API key: ${variable} found (${source}) but it does not look like a key for provider ${descriptor.provider}; check for a typo, quotes, or a key from another service`;
  }
  return `API key: ${variable} found (${source})`;
}

/** Providers named by the config (machines and fallbacks), in machine order. */
export function providersInUse(config: FactoryConfig): string[] {
  const providers = new Set<string>();
  for (const machine of MACHINES) {
    const m = config.machines[machine];
    providers.add(m.provider);
    if (m.fallback) providers.add(m.fallback.provider);
  }
  return [...providers];
}

/** One key line per provider in use (one line when an override runs every provider). */
export function apiKeyLines(
  providers: string[],
  catalog: Pick<EngineCatalog, "describe">,
  io: Io,
): string[] {
  const lines = new Set<string>();
  for (const provider of providers) {
    const descriptor = catalog.describe(provider);
    if (descriptor) lines.add(apiKeyLine(descriptor, io));
  }
  return [...lines];
}

/** The config and its engine problems, or why the config could not be loaded. Never throws. */
async function engineReport(
  env: RuntimeEnv,
  catalog: Pick<EngineCatalog, "describe" | "providers">,
): Promise<{ config?: FactoryConfig; lines: string[] }> {
  let config: FactoryConfig;
  try {
    config = await loadFactoryConfig(env.configPath);
  } catch (error) {
    return { lines: [`Config: not checked (${(error as Error).message})`] };
  }
  const problems = checkEngineAssignments(config, catalog);
  return { config, lines: problems.map((p) => `Engine problem: ${p}`) };
}

async function statusDetails(runsDir: string, records: TaskRecord[]): Promise<StatusDetails> {
  const runLog = new FsRunLog({ runsDir });
  const details: StatusDetails = new Map();
  for (const { task } of records) {
    const ref = { tenantId: task.tenantId, taskId: task.id };
    const run = RunStateSchema.safeParse(
      await runLog.readJson(ref, "run.json").catch(() => undefined),
    );
    if (!run.success) continue;
    const cost = CostSummarySchema.safeParse(
      await runLog.readJson(ref, "cost.json").catch(() => undefined),
    );
    details.set(task.id, {
      ...(cost.success ? { spentUsd: cost.data.totalUsd } : {}),
      ...(run.data.workspace ? { branch: run.data.workspace.branch } : {}),
    });
  }
  return details;
}

async function dispatch(command: string, rest: string[], io: Io): Promise<number> {
  switch (command) {
    case "help":
      io.out(HELP);
      return 0;
    case "task":
      return taskCommand(rest, io);
    case "resume":
      return resumeCommand(rest, io);
    case "cancel":
      return cancelCommand(rest, io);
    case "status": {
      const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
      const store = new SqliteTaskStore({ path: env.dbPath });
      try {
        const records = await store.list(env.tenantId);
        io.out(`Factory data: ${env.home}  (tenant ${env.tenantId})`);
        const catalog = describeEngines(env, io);
        const report = await engineReport(env, catalog);
        const providers = report.config ? providersInUse(report.config) : catalog.providers();
        for (const line of apiKeyLines(providers, catalog, io)) io.out(line);
        for (const line of report.lines) io.out(line);
        io.out(renderStatus(records, await statusDetails(env.runsDir, records)));
      } finally {
        await store.close();
      }
      return 0;
    }
    case "config": {
      const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
      const config = await loadFactoryConfig(env.configPath);
      for (const machine of MACHINES) {
        const m = config.machines[machine];
        const fallback = m.fallback ? ` (fallback ${m.fallback.provider}/${m.fallback.model})` : "";
        io.out(`${machine.padEnd(18)} ${m.provider}/${m.model}${fallback}  max $${m.maxBudgetUsd}`);
      }
      io.out(`limits: ${JSON.stringify(config.limits)}`);
      for (const problem of checkEngineAssignments(config, describeEngines(env, io))) {
        io.out(`Engine problem: ${problem}`);
      }
      return 0;
    }
    default:
      io.err(`Unknown command: ${command}\n\n${HELP}`);
      return 1;
  }
}

/** Runs the CLI and returns the exit code. */
export async function run(argv: string[], io: Io = defaultIo): Promise<number> {
  const command = argv[0];
  if (command === undefined || command.startsWith("-")) {
    const { values } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: false,
      options: { version: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    if (values.version) {
      io.out(VERSION);
      return 0;
    }
    io.out(HELP);
    return 0;
  }
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    io.out(HELP);
    return 0;
  }
  try {
    return await dispatch(command, rest, io);
  } catch (error) {
    io.err(error instanceof UsageError ? error.message : `Error: ${(error as Error).message}`);
    return 1;
  }
}
