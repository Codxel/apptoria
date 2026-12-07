import type { FactoryConfig, Machine } from "@apptoria/core";
import { MIN_STEP_BUDGET_USD } from "../budget.js";

export type Allowance = { machine: Machine; allowanceUsd: number };

/** Rounds down to a millionth of a dollar, so the split never sums above what is left. */
function floorMicro(usd: number): number {
  return Math.floor(usd * 1_000_000) / 1_000_000;
}

/**
 * Splits what is left of the task budget over the reviewers that still have to run (design 8.4
 * step 6). Each gets its configured cap when the caps fit; otherwise each gets a share of what
 * is left in proportion to its cap. Fails when any share is below the minimum step budget.
 */
export function splitAllowance(
  pending: readonly Machine[],
  config: FactoryConfig,
  remainingUsd: number,
):
  | { ok: true; allowances: Allowance[] }
  | { ok: false; machine: Machine; allowanceUsd: number; allowances: Allowance[] } {
  const caps = pending.map((machine) => ({ machine, cap: config.machines[machine].maxBudgetUsd }));
  const total = caps.reduce((sum, c) => sum + c.cap, 0);
  const left = Math.max(0, remainingUsd);
  const allowances = caps.map(({ machine, cap }) => ({
    machine,
    allowanceUsd: total <= left ? cap : floorMicro((left * cap) / total),
  }));
  const short = allowances.find((a) => a.allowanceUsd < MIN_STEP_BUDGET_USD);
  return short ? { ok: false, ...short, allowances } : { ok: true, allowances };
}
