import {
  CiReportSchema,
  type CostLedger,
  type CostSummary,
  CostSummarySchema,
  type FactoryConfig,
  type Machine,
  type RunLog,
  type SpendEntry,
  type StepClass,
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

export type GateResult =
  | { ok: true; cost: CostSummary }
  | {
      ok: false;
      note: string;
      /** Set when the task has less than the step's reserve left (milestone 8 item 15). */
      reserve?: { reserveUsd: number; remainingUsd: number; addUsd: number };
    };

/** Minimum budget for an agent step to start (design 5.5). */
export const MIN_STEP_BUDGET_USD = 0.01;

/**
 * Typical cost of one step of each class, measured in the first real trial (milestone 8 item 15,
 * decision 0028). A step starts only when the task has at least this much left; parallel
 * reviewers reserve the sum of those that will run. `budget.stepReserveUsd` overrides a class.
 * `adjust` (the bounded replan of item 20) is sized like the light plan; `scope` (the scope
 * ruling of the approval step) like the approver; `previewNote` from its machine cap.
 */
export const STEP_RESERVE_USD: Readonly<Record<StepClass, number>> = {
  analysis: 1.5,
  plan: 2.0,
  light: 0.6,
  refresh: 0.4,
  adjust: 0.6,
  build: 3.0,
  fix: 1.5,
  reviewer: 0.35,
  approver: 0.3,
  scope: 0.3,
  risk: 0.2,
  learning: 0.4,
  previewNote: 0.15,
  answer: 0.05,
};

/** The reserve of one step class: the config override, else `STEP_RESERVE_USD`. */
export function stepReserve(config: Pick<FactoryConfig, "budget">, step: StepClass): number {
  return config.budget?.stepReserveUsd?.[step] ?? STEP_RESERVE_USD[step];
}

/** The reserve of the steps about to run together (several reviewers count one each). */
export function reserveFor(
  config: Pick<FactoryConfig, "budget">,
  steps: StepClass | readonly StepClass[],
): number {
  const list: readonly StepClass[] = typeof steps === "string" ? [steps] : steps;
  return Math.round(list.reduce((sum, s) => sum + stepReserve(config, s), 0) * 100) / 100;
}

/**
 * The steps that usually still follow a step of each class before the task is done (repeat trial
 * of milestone 8): the suggested amount covers them too, so the Operator is not asked again at
 * the next step. An estimate: a fix round or another increment is not counted.
 */
const AFTER_BUILD: readonly StepClass[] = [
  "reviewer",
  "reviewer",
  "reviewer",
  "reviewer",
  "approver",
  "risk",
  "learning",
];
const BUILD_ON: readonly StepClass[] = ["build", ...AFTER_BUILD];
const TAIL_STEPS: Readonly<Record<StepClass, readonly StepClass[]>> = {
  analysis: ["plan", ...BUILD_ON],
  plan: BUILD_ON,
  light: BUILD_ON,
  refresh: BUILD_ON,
  adjust: BUILD_ON,
  build: AFTER_BUILD,
  fix: ["reviewer", "reviewer", "approver", "risk", "learning"],
  reviewer: ["approver", "risk", "learning"],
  approver: ["risk", "learning"],
  scope: ["risk", "learning"],
  risk: ["learning"],
  learning: [],
  previewNote: [],
  answer: [],
};

/** The reserve of what usually follows `steps` until the task is done (see `TAIL_STEPS`). */
export function tailReserve(
  config: Pick<FactoryConfig, "budget">,
  steps: StepClass | readonly StepClass[],
): number {
  const list: readonly StepClass[] = typeof steps === "string" ? [steps] : steps;
  const first = list[0];
  return first === undefined ? 0 : reserveFor(config, TAIL_STEPS[first]);
}

/** What to add so the reserve fits: `reserve - remaining`, rounded up to the next 0.50, at least 0.50. */
export function addBudgetUsd(reserveUsd: number, remainingUsd: number): number {
  const missing = reserveUsd - Math.max(0, remainingUsd);
  // The epsilon keeps 1.5000000001 (a float sum) at 1.50.
  const halves = Math.ceil(missing * 2 - 1e-9);
  return Math.max(1, halves) / 2;
}

/** The exact command that adds budget to a task and continues it. */
export function addBudgetCommand(taskId: string, usd: number): string {
  return `apptoria resume ${taskId} --add-budget ${usd.toFixed(2)}`;
}

/** The block note when the task has less than the next step's reserve left. */
export function reserveNote(input: {
  taskId: string;
  steps: StepClass | readonly StepClass[];
  reserveUsd: number;
  remainingUsd: number;
  /** The reserve of the steps that usually follow (`tailReserve`); the command covers it too. */
  tailUsd?: number;
}): string {
  const list: readonly StepClass[] = typeof input.steps === "string" ? [input.steps] : input.steps;
  const counts = new Map<StepClass, number>();
  for (const s of list) counts.set(s, (counts.get(s) ?? 0) + 1);
  const what = [...counts.entries()].map(([s, n]) => (n > 1 ? `${n} ${s} steps` : s)).join(", ");
  const add = addBudgetUsd(input.reserveUsd + (input.tailUsd ?? 0), input.remainingUsd);
  const rest = (input.tailUsd ?? 0) > 0 ? " (about what the rest of the task needs)" : "";
  return `Budget reserve: the next step (${what}) needs about $${input.reserveUsd.toFixed(2)} and $${Math.max(0, input.remainingUsd).toFixed(2)} is left. Nothing done so far is lost. Run: ${addBudgetCommand(input.taskId, add)}${rest}`;
}

export function budgetNote(cost: CostSummary): string {
  return `Budget exhausted: spent $${cost.totalUsd.toFixed(2)} of $${cost.budgetUsd.toFixed(2)}`;
}

/**
 * The note of a step the engine cut at the task budget (milestone 8 item 15): what it committed
 * stays, and the command adds what the step's reserve needs.
 */
export function cutStepNote(
  cost: CostSummary,
  taskId: string,
  reserveUsd: number | undefined,
): string {
  const base = budgetNote(cost);
  if (reserveUsd === undefined) return base;
  const left = remaining(cost.budgetUsd, cost.totalUsd);
  return `${base}. Work already committed stays. Run: ${addBudgetCommand(taskId, addBudgetUsd(reserveUsd, left))}`;
}

/**
 * Checks the task budget and the active duration limit before an agent step. With `reserveUsd`
 * (milestone 8 item 15) the step needs at least that much left; without it, the minimum step
 * budget, as before.
 */
export function checkLimits(
  cost: CostSummary,
  config: FactoryConfig,
  reserve?: { taskId: string; steps: StepClass | readonly StepClass[] },
): GateResult {
  const left = remaining(cost.budgetUsd, cost.totalUsd);
  if (left < MIN_STEP_BUDGET_USD && reserve === undefined) {
    return { ok: false, note: budgetNote(cost) };
  }
  if (reserve !== undefined) {
    const reserveUsd = Math.max(MIN_STEP_BUDGET_USD, reserveFor(config, reserve.steps));
    if (left < reserveUsd) {
      const tailUsd = tailReserve(config, reserve.steps);
      const addUsd = addBudgetUsd(reserveUsd + tailUsd, left);
      // An exhausted budget keeps its words; the command is added either way.
      const note =
        left < MIN_STEP_BUDGET_USD
          ? `${budgetNote(cost)}. Nothing done so far is lost. Run: ${addBudgetCommand(reserve.taskId, addUsd)}`
          : reserveNote({ ...reserve, reserveUsd, remainingUsd: left, tailUsd });
      return { ok: false, note, reserve: { reserveUsd, remainingUsd: left, addUsd } };
    }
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
/** Where the effective daily cap comes from (milestone 8 item 31). */
export type DailyCapSource = "env" | "config" | "default";

/**
 * Milestone 8 item 31: the effective daily cap and its source. `env` is
 * `APPTORIA_DAILY_BUDGET_USD` (0 or off means no cap), `config` is `limits.dailyBudgetUsd`, and
 * `default` means neither is set: no cap.
 */
export function dailyCapWithSource(
  config: FactoryConfig | undefined,
  env: { dailyBudgetUsd?: number },
): { capUsd?: number; source: DailyCapSource } {
  if (env.dailyBudgetUsd !== undefined) {
    return env.dailyBudgetUsd > 0
      ? { capUsd: env.dailyBudgetUsd, source: "env" }
      : { source: "env" };
  }
  const fromConfig = config?.limits.dailyBudgetUsd;
  if (fromConfig !== undefined) {
    return fromConfig > 0 ? { capUsd: fromConfig, source: "config" } : { source: "config" };
  }
  return { source: "default" };
}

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
