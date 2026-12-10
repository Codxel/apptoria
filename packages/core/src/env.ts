import { isAbsolute, join, resolve } from "node:path";

/**
 * Runtime settings. They come only from environment variables (decision 0013; the CLI adds
 * a local `.env` file, decision 0017), so the same
 * code runs on the Operator's machine and in a container. Every default lives inside the
 * factory folder (the clone), so a local install writes nothing elsewhere (decision 0015).
 */
export type RuntimeEnv = {
  /** Factory data folder: database, audit log, backups. `APPTORIA_HOME`, default `<factory>/.apptoria`. */
  home: string;
  /** SQLite database file. `APPTORIA_DB_PATH`, default `<home>/factory.db`. */
  dbPath: string;
  /** Audit log folder. Always `<home>/runs`. */
  runsDir: string;
  /** Workspace with one git repo per product. `APPTORIA_PROJECTS_DIR`, default `<home>/projects`. */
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
  /**
   * Engine override. `APPTORIA_AGENT_RUNNER`: unset means each machine runs on the provider named
   * in its config. A provider name forces every machine onto that engine; `fake` forces the
   * scripted engine. Checked by the CLI composition, which knows the registered providers.
   */
  agentRunner?: string;
  /** Scripted steps first, the real engine after (planted-flaw smoke). `APPTORIA_FAKE_FALLTHROUGH=1`. */
  fakeFallthrough: boolean;
  /** Script for the fake runner. `APPTORIA_FAKE_SCRIPT`. */
  fakeScriptPath?: string;
  /** Claude agent settings and caches (`CLAUDE_CONFIG_DIR`). Always `<home>/claude`. */
  agentConfigDir: string;
  /** Temp folder for agent processes (`TMPDIR`, `TEMP`, `TMP`). Always `<home>/tmp`. */
  tempDir: string;
  /** Browsers the Operator installed for screenshots. Always `<home>/browsers`. */
  browsersDir: string;
  /** The background runner's files: `runner.json`, logs, and notices. Always `<home>/runner`. */
  runnerDir: string;
  /** Local backups. Always `<home>/backups`. */
  backupsDir: string;
  /** Off-machine copy of every backup. `APPTORIA_BACKUP_DIR`, absolute after `~` expansion. */
  backupTargetDir?: string;
  /**
   * The daily spend cap from `APPTORIA_DAILY_BUDGET_USD`, over `limits.dailyBudgetUsd`: a
   * positive number, or 0 for no cap (`0` or `off`). Unset when the variable is.
   */
  dailyBudgetUsd?: number;
  /** Browser channel for screenshots, for example `chrome`. `APPTORIA_BROWSER_CHANNEL`. */
  browserChannel?: string;
  /**
   * `APPTORIA_AUTO_MERGE` is `0`, `off`, or `false`: no automatic merge in this session. It only
   * turns automatic merge off; it cannot turn it on against the config.
   */
  autoMergeOff: boolean;
  /**
   * `APPTORIA_LEARNING` is `0`, `off`, or `false`: no learning step after a merge in this session
   * (milestone 5 design 3.6). It only turns the step off.
   */
  learningOff: boolean;
  /**
   * `APPTORIA_PREVIEWS` is `0`, `off`, or `false`: no preview is recorded or started in this
   * session (milestone 6 design 3.6). It only turns previews off.
   */
  previewsOff: boolean;
  /**
   * `APPTORIA_NOTIFICATIONS` is `0`, `off`, or `false`: no desktop notification from the runner
   * in this session (milestone 8 item 28).
   */
  notificationsOff?: boolean;
  /**
   * `APPTORIA_TURNS` is `0`, `off`, or `false`: no turn check in this session (milestone 7 design
   * 3.6). Every plan builds at once; existing claims are still released.
   */
  turnsOff: boolean;
  /**
   * `APPTORIA_SYNC` is `0`, `off`, or `false`: a moved default branch waits for the Operator, as
   * before milestone 7, in this session.
   */
  syncOff: boolean;
};

type Env = Record<string, string | undefined>;

function absolute(path: string, homeDir: string): string {
  if (path === "~") return homeDir;
  if (path.startsWith("~/") || path.startsWith("~\\")) return join(homeDir, path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

/**
 * @param homeDir The user's home folder, used only to expand a `~` the Operator typed.
 * @param factoryRoot The factory folder (the clone or the image's app folder). Defaults hang
 *   off it, never off the user's home.
 */
export function loadRuntimeEnv(env: Env, homeDir: string, factoryRoot: string): RuntimeEnv {
  const value = (key: string) => {
    const v = env[key]?.trim();
    return v ? v : undefined;
  };
  const apptoriaHome = value("APPTORIA_HOME");
  const home = apptoriaHome ? absolute(apptoriaHome, homeDir) : join(factoryRoot, ".apptoria");
  const projectsDir = value("APPTORIA_PROJECTS_DIR");
  const configPath = value("APPTORIA_CONFIG");
  const brainDir = value("APPTORIA_BRAIN_DIR");
  const fakeScript = value("APPTORIA_FAKE_SCRIPT");
  const runner = value("APPTORIA_AGENT_RUNNER");
  const channel = value("APPTORIA_BROWSER_CHANNEL");
  const backupTarget = value("APPTORIA_BACKUP_DIR");
  const daily = value("APPTORIA_DAILY_BUDGET_USD");
  let dailyBudgetUsd: number | undefined;
  if (daily !== undefined) {
    dailyBudgetUsd = daily.toLowerCase() === "off" ? 0 : Number(daily);
    if (!Number.isFinite(dailyBudgetUsd) || dailyBudgetUsd < 0) {
      throw new Error(
        `APPTORIA_DAILY_BUDGET_USD must be a number of USD, or 0 or off for no cap (got "${daily}")`,
      );
    }
  }
  return {
    home,
    dbPath: absolute(value("APPTORIA_DB_PATH") ?? join(home, "factory.db"), homeDir),
    runsDir: join(home, "runs"),
    projectsDir: projectsDir ? absolute(projectsDir, homeDir) : join(home, "projects"),
    tenantId: value("APPTORIA_TENANT_ID") ?? "local",
    operator: value("APPTORIA_OPERATOR") ?? "operator",
    ...(configPath ? { configPath: absolute(configPath, homeDir) } : {}),
    worktreesDir: join(home, "worktrees"),
    ...(brainDir ? { factoryBrainDir: absolute(brainDir, homeDir) } : {}),
    ...(runner ? { agentRunner: runner } : {}),
    fakeFallthrough: value("APPTORIA_FAKE_FALLTHROUGH") === "1",
    autoMergeOff: ["0", "off", "false"].includes(value("APPTORIA_AUTO_MERGE")?.toLowerCase() ?? ""),
    learningOff: ["0", "off", "false"].includes(value("APPTORIA_LEARNING")?.toLowerCase() ?? ""),
    previewsOff: ["0", "off", "false"].includes(value("APPTORIA_PREVIEWS")?.toLowerCase() ?? ""),
    notificationsOff: ["0", "off", "false"].includes(
      value("APPTORIA_NOTIFICATIONS")?.toLowerCase() ?? "",
    ),
    turnsOff: ["0", "off", "false"].includes(value("APPTORIA_TURNS")?.toLowerCase() ?? ""),
    syncOff: ["0", "off", "false"].includes(value("APPTORIA_SYNC")?.toLowerCase() ?? ""),
    ...(fakeScript ? { fakeScriptPath: absolute(fakeScript, homeDir) } : {}),
    agentConfigDir: join(home, "claude"),
    tempDir: join(home, "tmp"),
    browsersDir: join(home, "browsers"),
    runnerDir: join(home, "runner"),
    backupsDir: join(home, "backups"),
    ...(backupTarget ? { backupTargetDir: absolute(backupTarget, homeDir) } : {}),
    ...(dailyBudgetUsd !== undefined ? { dailyBudgetUsd } : {}),
    ...(channel ? { browserChannel: channel } : {}),
  };
}
