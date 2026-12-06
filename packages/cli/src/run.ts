import { homedir } from "node:os";
import { parseArgs } from "node:util";
import { SqliteTaskStore } from "@apptoria/adapters";
import { loadRuntimeEnv, MACHINES } from "@apptoria/core";
import { loadFactoryConfig } from "./load-config.js";
import { renderStatus } from "./status.js";

const VERSION = "0.1.0";

const HELP = `Usage: factory <command> [options]

Commands:
  status            Show every task and its state
  config            Show the models, budgets, and limits in use
  help              Show this help

Environment:
  APPTORIA_HOME          Factory data folder (default ~/.apptoria)
  APPTORIA_DB_PATH       SQLite database (default <home>/factory.db)
  APPTORIA_PROJECTS_DIR  Product workspace (default ~/apptoria-projects)
  APPTORIA_TENANT_ID     Tenant for new tasks (default local)
  APPTORIA_CONFIG        Path to a compiled factory config module
  ANTHROPIC_API_KEY      Claude Console API key with a spend limit`;

export type Io = {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  homeDir: string;
};

const defaultIo: Io = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
  homeDir: homedir(),
};

/** Runs the CLI and returns the exit code. */
export async function run(argv: string[], io: Io = defaultIo): Promise<number> {
  const { positionals, values } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: { version: { type: "boolean" }, help: { type: "boolean", short: "h" } },
  });
  if (values.version) {
    io.out(VERSION);
    return 0;
  }
  const command = values.help ? "help" : (positionals[0] ?? "help");
  const env = loadRuntimeEnv(io.env, io.homeDir);

  switch (command) {
    case "help":
      io.out(HELP);
      return 0;
    case "status": {
      const store = new SqliteTaskStore({ path: env.dbPath });
      try {
        io.out(`Factory data: ${env.home}  (tenant ${env.tenantId})`);
        io.out(renderStatus(await store.list(env.tenantId)));
      } finally {
        await store.close();
      }
      return 0;
    }
    case "config": {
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
