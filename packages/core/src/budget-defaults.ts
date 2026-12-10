import type { FactoryConfig } from "./config.js";
import type { TaskKind } from "./task.js";

/**
 * Default task budget in USD by task kind (milestone 8 item 23, decision 0028). Tasks of kind
 * `brain` are refused at intake today; the value is kept for when they come back.
 */
export const DEFAULT_BUDGET_BY_KIND: Readonly<Record<TaskKind, number>> = {
  feature: 8,
  bugfix: 5,
  chore: 5,
  new_project: 25,
  brain: 2,
};

/** Where a task's budget came from, for `apptoria task` and `intake/input.json`. */
export type BudgetSource =
  /** `--budget` on the command line (or the caller's own value). */
  | "flag"
  /** `budget.defaultByKind` in the config. */
  | "config_kind"
  /** The built-in default of the kind (`DEFAULT_BUDGET_BY_KIND`). */
  | "kind_default"
  /** `limits.taskBudgetUsd`, for a kind no table lists. */
  | "config_default";

/**
 * The budget of a new task: `--budget` wins, then `budget.defaultByKind` of the config, then the
 * built-in default of the kind, then `limits.taskBudgetUsd`.
 */
export function resolveTaskBudget(
  config: Pick<FactoryConfig, "budget" | "limits">,
  kind: TaskKind,
  flagUsd?: number,
): { usd: number; source: BudgetSource } {
  if (flagUsd !== undefined) return { usd: flagUsd, source: "flag" };
  const configured = config.budget?.defaultByKind?.[kind];
  if (configured !== undefined) return { usd: configured, source: "config_kind" };
  const builtIn = (DEFAULT_BUDGET_BY_KIND as Partial<Record<string, number>>)[kind];
  if (builtIn !== undefined) return { usd: builtIn, source: "kind_default" };
  return { usd: config.limits.taskBudgetUsd, source: "config_default" };
}

/** Words for a budget source, for the line `apptoria task` prints. */
export function budgetSourceText(kind: TaskKind, source: BudgetSource): string {
  switch (source) {
    case "flag":
      return "from --budget";
    case "config_kind":
      return `default for ${kind} from budget.defaultByKind in the config`;
    case "kind_default":
      return `default for ${kind}`;
    case "config_default":
      return "default from limits.taskBudgetUsd in the config";
  }
}
