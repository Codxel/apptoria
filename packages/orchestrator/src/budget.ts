import {
  CiReportSchema,
  type CostLedger,
  type CostSummary,
  CostSummarySchema,
  type FactoryConfig,
  type Machine,
  type RunLog,
  type SpendEntry,
  type StepMeta,
  StepMetaSchema,
  type Task,
  type TaskRef,
  type TaskStore,
} from "@apptoria/core";

export const COST_PATH = "cost.json";

/** `meta.json` holds a step's final attempt; earlier attempts are `meta.attempt-K.json`. */
const META_FILE = /(^|\/)meta(\.attempt-\d+)?\.json$/;
const CI_REPORT = /^03-verify\/[^/]+\/ci-report\.json$/;

export function isMetaPath(path: string): boolean {
  return META_FILE.test(path);
}

/** Every StepMeta in the run, including retry attempts. */
export async function readMetas(runLog: RunLog, ref: TaskRef): Promise<StepMeta[]> {
  const paths = (await runLog.list(ref, "")).filter(isMetaPath);
  const metas: StepMeta[] = [];
  for (const path of paths) {
    const raw = await runLog.readJson(ref, path);
    if (raw !== undefined) metas.push(StepMetaSchema.parse(raw));
  }
  return metas;
}

/** Time spent running verification commands, from every CI report. */
export async function verifyDurationMs(runLog: RunLog, ref: TaskRef): Promise<number> {
  const paths = (await runLog.list(ref, "03-verify/")).filter((p) => CI_REPORT.test(p));
  let total = 0;
  for (const path of paths) {
    const parsed = CiReportSchema.safeParse(await runLog.readJson(ref, path));
    if (parsed.success) for (const check of parsed.data.checks) total += check.durationMs;
  }
  return total;
}

export function spent(metas: StepMeta[]): number {
  return metas.reduce((sum, m) => sum + m.costUsd, 0);
}

export function remaining(budgetUsd: number, spentUsd: number): number {
  return budgetUsd - spentUsd;
}

/** Spend cap for one run of a machine: the machine cap, never more than what is left. */
export function capFor(config: FactoryConfig, machine: Machine, remainingUsd: number): number {
  return Math.max(0, Math.min(config.machines[machine].maxBudgetUsd, remainingUsd));
}

/** Active time: agent steps plus verification. Waiting on a human is not counted. */
export function activeDurationMs(metas: StepMeta[], verifyMs: number): number {
  return metas.reduce((sum, m) => sum + m.durationMs, 0) + verifyMs;
}

/** Derives `cost.json` from the metas on disk, so it survives restarts. */
export async function computeCost(runLog: RunLog, ref: TaskRef, task: Task): Promise<CostSummary> {
  const metas = await readMetas(runLog, ref);
  const byMachine: Record<string, number> = {};
  for (const m of metas) byMachine[m.machine] = (byMachine[m.machine] ?? 0) + m.costUsd;
  return CostSummarySchema.parse({
    schemaVersion: 1,
    taskId: task.id,
    budgetUsd: task.budgetUsd,
    totalUsd: spent(metas),
    supervisorUsd: byMachine.supervisor ?? 0,
    byMachine,
    activeDurationMs: activeDurationMs(metas, await verifyDurationMs(runLog, ref)),
  });
}

/** Rewrites `cost.json` and returns it. */
export async function writeCost(runLog: RunLog, ref: TaskRef, task: Task): Promise<CostSummary> {
  const cost = await computeCost(runLog, ref, task);
  await runLog.writeJson(ref, COST_PATH, cost, "internal");
  return cost;
}

export type GateResult = { ok: true; cost: CostSummary } | { ok: false; note: string };

/** Minimum budget for an agent step to start (design 5.5). */
export const MIN_STEP_BUDGET_USD = 0.01;

export function budgetNote(cost: CostSummary): string {
  return `Budget exhausted: spent $${cost.totalUsd.toFixed(2)} of $${cost.budgetUsd.toFixed(2)}`;
}

/** Checks the task budget and the active duration limit before an agent step. */
export function checkLimits(cost: CostSummary, config: FactoryConfig): GateResult {
  if (remaining(cost.budgetUsd, cost.totalUsd) < MIN_STEP_BUDGET_USD) {
    return { ok: false, note: budgetNote(cost) };
  }
  const limitMs = config.limits.maxTaskDurationMinutes * 60_000;
  if (cost.activeDurationMs > limitMs) {
    const minutes = Math.round(cost.activeDurationMs / 60_000);
    return {
      ok: false,
      note: `Active duration limit reached: ${minutes} of ${config.limits.maxTaskDurationMinutes} minutes`,
    };
  }
  return { ok: true, cost };
}

/** The ledger row of one step meta (design section 8). */
export function toSpendEntry(meta: StepMeta): SpendEntry {
  return {
    tenantId: meta.tenantId,
    taskId: meta.taskId,
    projectId: meta.projectId,
    machine: meta.machine,
    step: meta.step,
    ...(meta.provider !== undefined ? { provider: meta.provider } : {}),
    model: meta.model,
    startedAt: meta.startedAt,
    finishedAt: meta.finishedAt,
    costUsd: meta.costUsd,
    inputTokens: meta.tokens.input,
    outputTokens: meta.tokens.output,
    cacheReadTokens: meta.tokens.cacheRead,
    cacheCreationTokens: meta.tokens.cacheCreation,
    result: meta.result,
  };
}

/**
 * The factory's daily spend cap in USD, or undefined for none: `APPTORIA_DAILY_BUDGET_USD`
 * (0 or off means none) over `limits.dailyBudgetUsd`.
 */
export function dailyCapUsd(
  config: FactoryConfig,
  env: { dailyBudgetUsd?: number },
): number | undefined {
  const cap = env.dailyBudgetUsd ?? config.limits.dailyBudgetUsd;
  return cap !== undefined && cap > 0 ? cap : undefined;
}

/** Local midnight at the start of the day that contains `d`. */
export function startOfLocalDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}

/** The next local midnight after `d`. */
export function nextLocalMidnight(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1);
}

export function dailyCapNote(spentUsd: number, capUsd: number): string {
  return `Daily spend cap reached: $${spentUsd.toFixed(2)} of $${capUsd.toFixed(2)}`;
}

/**
 * The daily cap before an agent step: reached when less than the minimum step budget is left
 * today. Otherwise returns what is left today.
 */
export function dailyGate(
  spentTodayUsd: number,
  capUsd: number,
): { ok: true; remainingUsd: number } | { ok: false; note: string } {
  const left = capUsd - spentTodayUsd;
  if (left < MIN_STEP_BUDGET_USD) return { ok: false, note: dailyCapNote(spentTodayUsd, capUsd) };
  return { ok: true, remainingUsd: left };
}

/**
 * Rescans the step metas of every task of the tenant into the ledger (`INSERT OR IGNORE`, so a
 * rerun adds only what is missing). Returns the number of metas read.
 */
export async function backfillSpend(
  deps: { store: Pick<TaskStore, "list">; runLog: RunLog; ledger: CostLedger },
  tenantId: string,
): Promise<number> {
  let count = 0;
  for (const { task } of await deps.store.list(tenantId)) {
    const metas = await readMetas(deps.runLog, refOfTask(task)).catch(() => []);
    await deps.ledger.record(metas.map(toSpendEntry));
    count += metas.length;
  }
  return count;
}

function refOfTask(task: Pick<Task, "tenantId" | "id">): TaskRef {
  return { tenantId: task.tenantId, taskId: task.id };
}
