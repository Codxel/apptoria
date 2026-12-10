import { FsRunLog, SqliteCostLedger, SqliteTaskStore } from "@apptoria/adapters";
import {
  COST_GROUPINGS,
  type CostFilter,
  type CostGrouping,
  type FactoryConfig,
  loadRuntimeEnv,
  type RuntimeEnv,
  type Task,
} from "@apptoria/core";
import { backfillSpend, dailyCapUsd, startOfLocalDay } from "@apptoria/orchestrator";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { parse, requireTaskId, UsageError } from "./task-command.js";

const PERIODS = ["today", "week", "month", "all"] as const;
type Period = (typeof PERIODS)[number];
const TOP_TASKS = 5;

const usd = (n: number) => `$${n.toFixed(2)}`;
const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local `YYYY-MM-DD HH:MM`. */
function localTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** Where each period starts, in local time. */
export function periodStart(period: Period, now: Date): Date | undefined {
  const today = startOfLocalDay(now);
  switch (period) {
    case "today":
      return today;
    case "week":
      return new Date(today.getFullYear(), today.getMonth(), today.getDate() - 6);
    case "month":
      return new Date(today.getFullYear(), today.getMonth(), 1);
    default:
      return undefined;
  }
}

const PERIOD_LABEL: Record<Period, string> = {
  today: "today",
  week: "the last 7 days",
  month: "this month",
  all: "all time",
};

/**
 * A date from the command line: `YYYY-MM-DD` is local midnight of that day (with `endOfDay`, the
 * midnight after it, so `--until` includes the day), anything else must parse as a date and time.
 */
export function parseDateFlag(value: string, flag: string, endOfDay = false): Date {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (day) {
    const d = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + (endOfDay ? 1 : 0));
    if (!Number.isNaN(d.getTime())) return d;
  }
  const t = Date.parse(value);
  if (Number.isNaN(t)) throw new UsageError(`${flag} must be a date such as 2026-12-07`);
  return new Date(t);
}

/** Today's spend since local midnight. */
export async function spentToday(
  ledger: Pick<SqliteCostLedger, "total">,
  tenantId: string,
  now: Date = new Date(),
): Promise<number> {
  return ledger.total({ tenantId, since: startOfLocalDay(now).toISOString() });
}

/** `Today: $3.20 of $30.00`, or with no cap `Today: $3.20 (no daily cap)`. */
export function todayLine(spentUsd: number, capUsd: number | undefined): string {
  return capUsd === undefined
    ? `Today: ${usd(spentUsd)} (no daily cap)`
    : `Today: ${usd(spentUsd)} of ${usd(capUsd)}`;
}

/** Where a daily cap comes from, in words. */
const CAP_SOURCE_TEXT: Record<string, string> = {
  env: "APPTORIA_DAILY_BUDGET_USD",
  config: "limits.dailyBudgetUsd",
  default: "no setting",
};

/**
 * Milestone 8 item 31: the `Today:` line of `status` with whose cap it is. The runner's cap
 * (recorded when it started) when a runner runs; else this shell's, marked so.
 */
export function capLine(
  spentUsd: number,
  input: {
    runner?: { capUsd?: number; source: string };
    runnerLive: boolean;
    shell: { capUsd?: number; source: string };
  },
): string {
  const from = (source: string) => CAP_SOURCE_TEXT[source] ?? source;
  if (input.runner) {
    return `${todayLine(spentUsd, input.runner.capUsd)} (the runner's cap, from ${from(input.runner.source)})`;
  }
  const whose = input.runnerLive
    ? "this shell; the runner did not record its cap, restart it to see it"
    : "this shell; no runner";
  return `${todayLine(spentUsd, input.shell.capUsd)} (${whose})`;
}

/** The daily cap from the config and the environment; undefined when there is none or no config. */
export async function loadDailyCap(env: RuntimeEnv): Promise<number | undefined> {
  let config: FactoryConfig;
  try {
    config = await loadFactoryConfig(env.configPath);
  } catch {
    return env.dailyBudgetUsd !== undefined && env.dailyBudgetUsd > 0
      ? env.dailyBudgetUsd
      : undefined;
  }
  return dailyCapUsd(config, env);
}

function taskLabel(tasks: Map<string, Task>, id: string): string {
  const task = tasks.get(id);
  return task ? `${id}  ${task.projectId}  ${task.title}` : id;
}

/**
 * `apptoria cost [T-NNNN] [--by ...] [--project <id>] [--period ...] [--since] [--until] [--json]
 * [--rebuild]` (design section 8): spend from the ledger, Operator-only output. Spends nothing.
 */
export async function costCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    by: { type: "string" },
    project: { type: "string" },
    period: { type: "string" },
    since: { type: "string" },
    until: { type: "string" },
    json: { type: "boolean" },
    rebuild: { type: "boolean" },
  });
  const taskId =
    positionals.length > 0 ? requireTaskId(positionals, "apptoria cost [T-NNNN]") : undefined;
  let by: CostGrouping | undefined;
  if (values.by !== undefined) {
    if (!(COST_GROUPINGS as readonly string[]).includes(String(values.by))) {
      throw new UsageError(`--by must be one of ${COST_GROUPINGS.join(", ")}`);
    }
    by = values.by as CostGrouping;
  }
  let period: Period | undefined;
  if (values.period !== undefined) {
    if (!(PERIODS as readonly string[]).includes(String(values.period))) {
      throw new UsageError(`--period must be one of ${PERIODS.join(", ")}`);
    }
    period = values.period as Period;
  }
  const now = new Date();
  const since =
    typeof values.since === "string"
      ? parseDateFlag(values.since, "--since")
      : period
        ? periodStart(period, now)
        : undefined;
  const until =
    typeof values.until === "string" ? parseDateFlag(values.until, "--until", true) : undefined;
  const projectId = typeof values.project === "string" ? values.project : undefined;

  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const ledger = new SqliteCostLedger({ path: env.dbPath });
  const store = new SqliteTaskStore({ path: env.dbPath });
  try {
    const runLog = new FsRunLog({ runsDir: env.runsDir });
    // The first look at the ledger reads the run folders once (tasks from before the ledger).
    if (values.rebuild || !(await ledger.backfilled(env.tenantId))) {
      const count = await backfillSpend({ store, runLog, ledger }, env.tenantId);
      await ledger.markBackfilled(env.tenantId);
      if (values.rebuild) {
        const total = await ledger.total({ tenantId: env.tenantId });
        io.out(
          `Rescanned ${count} step record(s) from the run folders. The ledger holds ${usd(total)} in all.`,
        );
        return 0;
      }
    }
    const tasks = new Map((await store.list(env.tenantId)).map((r) => [r.task.id, r.task]));
    const filter: CostFilter = {
      tenantId: env.tenantId,
      ...(since ? { since: since.toISOString() } : {}),
      ...(until ? { until: until.toISOString() } : {}),
      ...(projectId ? { projectId } : {}),
      ...(taskId ? { taskId } : {}),
    };
    const range =
      values.since !== undefined || values.until !== undefined
        ? "the chosen dates"
        : PERIOD_LABEL[period ?? "all"];
    if (by) return await byView(io, ledger, tasks, { ...filter, by }, range, Boolean(values.json));
    if (taskId) return await taskView(io, ledger, env, tasks, taskId, Boolean(values.json));
    return await defaultView(io, ledger, env, tasks, filter, now, Boolean(values.json));
  } finally {
    await ledger.close();
    await store.close();
  }
}

/** Today, the last 7 days, the month, and all time, then the top tasks. */
async function defaultView(
  io: Io,
  ledger: SqliteCostLedger,
  env: RuntimeEnv,
  tasks: Map<string, Task>,
  filter: CostFilter,
  now: Date,
  json: boolean,
): Promise<number> {
  const total = (period: Period) => {
    const start = periodStart(period, now);
    return ledger.total({ ...filter, ...(start ? { since: start.toISOString() } : {}) });
  };
  const cap = await loadDailyCap(env);
  const totals = {
    today: await total("today"),
    week: await total("week"),
    month: await total("month"),
    all: await total("all"),
  };
  const top = (await ledger.summarize({ ...filter, by: "task" })).slice(0, TOP_TASKS);
  if (json) {
    io.out(
      JSON.stringify(
        {
          ...totals,
          dailyCapUsd: cap ?? null,
          ...(filter.projectId ? { projectId: filter.projectId } : {}),
          topTasks: top.map((r) => ({ taskId: r.key, costUsd: r.costUsd, steps: r.steps })),
        },
        null,
        2,
      ),
    );
    return 0;
  }
  const scope = filter.projectId ? `project ${filter.projectId}` : `tenant ${env.tenantId}`;
  io.out(`Spend (${scope})`);
  const capText = cap !== undefined && !filter.projectId ? ` of ${usd(cap)} daily cap` : "";
  io.out(`  Today        ${usd(totals.today)}${capText}`);
  io.out(`  Last 7 days  ${usd(totals.week)}`);
  io.out(`  This month   ${usd(totals.month)}`);
  io.out(`  All time     ${usd(totals.all)}`);
  if (top.length === 0) {
    io.out("No spend recorded yet.");
    return 0;
  }
  io.out(`Top tasks (${top.length}, all time):`);
  for (const row of top) {
    io.out(`  ${taskLabel(tasks, row.key ?? "")}  ${usd(row.costUsd)}`);
  }
  return 0;
}

/** `--by`: one line per group, largest first. */
async function byView(
  io: Io,
  ledger: SqliteCostLedger,
  tasks: Map<string, Task>,
  query: CostFilter & { by: CostGrouping },
  range: string,
  json: boolean,
): Promise<number> {
  const rows = await ledger.summarize(query);
  if (json) {
    io.out(JSON.stringify(rows, null, 2));
    return 0;
  }
  const scope = [
    query.projectId ? `project ${query.projectId}` : "",
    query.taskId ? query.taskId : "",
  ]
    .filter(Boolean)
    .join(", ");
  io.out(`Spend by ${query.by} (${range}${scope ? `, ${scope}` : ""})`);
  if (rows.length === 0) {
    io.out("No spend recorded for this selection.");
    return 0;
  }
  for (const row of rows) {
    const key =
      row.key === null
        ? "(not recorded)"
        : query.by === "task"
          ? taskLabel(tasks, row.key)
          : row.key;
    io.out(
      `  ${key}  ${usd(row.costUsd)}  ${row.steps} step${row.steps === 1 ? "" : "s"}, ${row.inputTokens} in / ${row.outputTokens} out tokens`,
    );
  }
  const sum = rows.reduce((s, r) => s + r.costUsd, 0);
  io.out(`  Total  ${usd(sum)}`);
  return 0;
}

/** `cost T-NNNN`: budget, spend by machine, and every step. */
async function taskView(
  io: Io,
  ledger: SqliteCostLedger,
  env: RuntimeEnv,
  tasks: Map<string, Task>,
  taskId: string,
  json: boolean,
): Promise<number> {
  const task = tasks.get(taskId);
  if (!task) throw new UsageError(`Task ${taskId} not found`);
  const entries = await ledger.entries(env.tenantId, taskId);
  const spent = entries.reduce((s, e) => s + e.costUsd, 0);
  const byMachine = new Map<string, number>();
  for (const e of entries) byMachine.set(e.machine, (byMachine.get(e.machine) ?? 0) + e.costUsd);
  if (json) {
    io.out(
      JSON.stringify(
        {
          taskId,
          budgetUsd: task.budgetUsd,
          spentUsd: spent,
          byMachine: Object.fromEntries(byMachine),
          steps: entries,
        },
        null,
        2,
      ),
    );
    return 0;
  }
  io.out(taskLabel(tasks, taskId));
  io.out(
    `Budget: ${usd(task.budgetUsd)}, spent ${usd(spent)} (${usd(Math.max(0, task.budgetUsd - spent))} left)`,
  );
  if (entries.length === 0) {
    io.out("No steps recorded yet.");
    return 0;
  }
  const machines = [...byMachine]
    .sort((a, b) => b[1] - a[1])
    .map(([m, v]) => `${m} ${usd(v)}`)
    .join(", ");
  io.out(`By machine: ${machines}`);
  io.out("Steps:");
  for (const e of entries) {
    const engine = `${e.provider ?? "(not recorded)"} ${e.model}`;
    const tokens = `${e.inputTokens} in, ${e.outputTokens} out, cache ${e.cacheReadTokens} read, ${e.cacheCreationTokens} written`;
    io.out(
      `  ${localTime(e.startedAt)}  ${e.step} (${e.machine})  ${engine}  ${tokens}  ${usd(e.costUsd)}  ${e.result}`,
    );
  }
  return 0;
}
