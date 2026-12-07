/**
 * The spend ledger (milestone 3 design 4.4 and section 8): one row per agent step attempt,
 * derived from the step metas, which stay the truth.
 */
export type SpendEntry = {
  tenantId: string;
  taskId: string;
  projectId: string;
  machine: string;
  step: string;
  /** Absent in milestone 1 metas. */
  provider?: string;
  model: string;
  startedAt: string;
  finishedAt: string;
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  result: string;
};

export const COST_GROUPINGS = [
  "task",
  "project",
  "machine",
  "provider",
  "model",
  "day",
  "month",
] as const;
export type CostGrouping = (typeof COST_GROUPINGS)[number];

/** Filters shared by `total` and `summarize`. Times are ISO strings; `until` is exclusive. */
export type CostFilter = {
  tenantId: string;
  since?: string;
  until?: string;
  projectId?: string;
  taskId?: string;
};

export type CostQuery = CostFilter & { by: CostGrouping };

/** One group of `summarize`. `key` is null for a missing provider (milestone 1 metas). */
export type CostRow = {
  key: string | null;
  costUsd: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
};
