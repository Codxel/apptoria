import { isAbsolute, join, resolve } from "node:path";

/**
 * Runtime settings. They come only from environment variables (decision 0013), so the same
 * code runs on the Operator's machine and in a container.
 */
export type RuntimeEnv = {
  /** Factory data folder: database, audit log, backups. `APPTORIA_HOME`, default `~/.apptoria`. */
  home: string;
  /** SQLite database file. `APPTORIA_DB_PATH`, default `<home>/factory.db`. */
  dbPath: string;
  /** Audit log folder. Always `<home>/runs`. */
  runsDir: string;
  /** Workspace with one git repo per product. `APPTORIA_PROJECTS_DIR`, default `~/apptoria-projects`. */
  projectsDir: string;
  /** Tenant for new tasks. `APPTORIA_TENANT_ID`, default `local` (a single tenant in phase 1). */
  tenantId: string;
  /** Who is running the CLI, recorded as `requestedBy`. `APPTORIA_OPERATOR`, default `operator`. */
  operator: string;
  /** Optional path to a compiled factory config module. `APPTORIA_CONFIG`. */
  configPath?: string;
  /** Task worktrees, outside every product repo. Always `<home>/worktrees`. */
  worktreesDir: string;
  /** Factory brain folder. `APPTORIA_BRAIN_DIR`; when unset the CLI uses the installed `brain/`. */
  factoryBrainDir?: string;
  /** Agent engine. `APPTORIA_AGENT_RUNNER`: `claude` (default) or `fake` for key-free dry runs. */
  agentRunner: "claude" | "fake";
  /** Script for the fake runner. `APPTORIA_FAKE_SCRIPT`. */
  fakeScriptPath?: string;
};

type Env = Record<string, string | undefined>;

function absolute(path: string, homeDir: string): string {
  if (path === "~") return homeDir;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homeDir, path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

export function loadRuntimeEnv(env: Env, homeDir: string): RuntimeEnv {
  const value = (key: string) => {
    const v = env[key]?.trim();
    return v ? v : undefined;
  };
  const home = absolute(value("APPTORIA_HOME") ?? "~/.apptoria", homeDir);
  const configPath = value("APPTORIA_CONFIG");
  const brainDir = value("APPTORIA_BRAIN_DIR");
  const fakeScript = value("APPTORIA_FAKE_SCRIPT");
  const runner = value("APPTORIA_AGENT_RUNNER") ?? "claude";
  if (runner !== "claude" && runner !== "fake") {
    throw new Error(`APPTORIA_AGENT_RUNNER must be "claude" or "fake", got "${runner}"`);
  }
  return {
    home,
    dbPath: absolute(value("APPTORIA_DB_PATH") ?? join(home, "factory.db"), homeDir),
    runsDir: join(home, "runs"),
    projectsDir: absolute(value("APPTORIA_PROJECTS_DIR") ?? "~/apptoria-projects", homeDir),
    tenantId: value("APPTORIA_TENANT_ID") ?? "local",
    operator: value("APPTORIA_OPERATOR") ?? "operator",
    ...(configPath ? { configPath: absolute(configPath, homeDir) } : {}),
    worktreesDir: join(home, "worktrees"),
    ...(brainDir ? { factoryBrainDir: absolute(brainDir, homeDir) } : {}),
    agentRunner: runner,
    ...(fakeScript ? { fakeScriptPath: absolute(fakeScript, homeDir) } : {}),
  };
}
