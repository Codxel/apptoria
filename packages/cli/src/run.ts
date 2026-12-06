import { parseArgs } from "node:util";
import { FsRunLog, SqliteTaskStore } from "@apptoria/adapters";
import {
  CostSummarySchema,
  loadRuntimeEnv,
  MACHINES,
  RunStateSchema,
  type TaskRecord,
} from "@apptoria/core";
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
      --instructions "<text>"                   Required for a blocked task
      --no-input                                Never prompt
  cancel T-NNNN                 Cancel a task; its worktree goes away, a branch with commits stays
  status                        Show every task and its state
  config                        Show the models, budgets, and limits in use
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
  APPTORIA_AGENT_RUNNER  claude (default) or fake for a key-free dry run
  APPTORIA_FAKE_SCRIPT   Script for the fake runner (see examples/fake-run)
  ANTHROPIC_API_KEY      Claude Console API key with a spend limit (environment or .env in this folder)`;

/** Says whether the key is set and where it came from, never its value. */
export function apiKeyLine(runner: "claude" | "fake", io: Io): string {
  if (runner === "fake") return "API key: not needed (fake runner)";
  if (!io.env.ANTHROPIC_API_KEY?.trim()) {
    return "API key: ANTHROPIC_API_KEY missing (add it to .env in the factory folder)";
  }
  const source = io.envFromFile?.has("ANTHROPIC_API_KEY") ? ".env file" : "environment";
  const key = io.env.ANTHROPIC_API_KEY.trim();
  // Shape check only: Console keys start with sk-ant-. The value itself is never printed.
  if (!key.startsWith("sk-ant-")) {
    return `API key: ANTHROPIC_API_KEY found (${source}) but it does not look like a Claude Console key (expected it to start with sk-ant-); check for a typo, quotes, or a key from another service`;
  }
  return `API key: ANTHROPIC_API_KEY found (${source})`;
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
        io.out(apiKeyLine(env.agentRunner, io));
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
        const fallback = m.fallbackModel ? ` (fallback ${m.fallbackModel})` : "";
        io.out(`${machine.padEnd(18)} ${m.model}${fallback}  max $${m.maxBudgetUsd}`);
      }
      io.out(`limits: ${JSON.stringify(config.limits)}`);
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
