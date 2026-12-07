import {
  CiReportSchema,
  type CostSummary,
  CostSummarySchema,
  type FactoryConfig,
  type Machine,
  type RunLog,
  type StepMeta,
  StepMetaSchema,
  type Task,
  type TaskRef,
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
