import {
  type MergeDecision,
  MergeDecisionSchema,
  type OperatorAcceptedFinding,
  type ProjectHost,
  type ProjectRegistry,
  parseOperatorAccepted,
  type ReviewerKind,
  ReviewerKindSchema,
  ReviewSchema,
  type Risk,
  type RiskGateCheck,
  RiskGateCheckSchema,
  RiskSchema,
  type RunLog,
  RunStateSchema,
  type Severity,
  SeveritySchema,
  SpecSchema,
  type TaskRecord,
  type TaskStore,
  type Verdict,
  VerdictSchema,
} from "@apptoria/core";
import { computeCost } from "../budget.js";
import { paths } from "../handlers/paths.js";

/** One review of a round, by its counts. */
export type ReviewRoundEntry = {
  reviewer: ReviewerKind;
  status: "completed" | "skipped" | "carried_forward";
  findings: number;
  bySeverity: Partial<Record<Severity, number>>;
};

/** One review round: its reviews (none for an Operator change request) and its verdict. */
export type ReviewRound = {
  round: number;
  reviews: ReviewRoundEntry[];
  verdict?: Pick<Verdict, "decision" | "decidedBy" | "reasoning" | "headSha"> & {
    changes: number;
  };
};

/** Everything `apptoria review` shows (design section 7). Read-only; spends nothing. */
export type ReviewSummary = {
  record: TaskRecord;
  goal?: string;
  acceptanceCriteria: string[];
  branch?: string;
  baseRef?: string;
  baseSha?: string;
  /** Tip of the task branch, undefined when the branch is gone (merged or never created). */
  headSha?: string;
  /** From the task worktree; undefined when the worktree is gone. */
  diff?: {
    files: { path: string; status: string; additions: number; deletions: number }[];
    additions: number;
    deletions: number;
    /** Only when asked for (`--diff`). */
    patch?: string;
  };
  rounds: ReviewRound[];
  /** Findings the Operator accepted with `apptoria accept` (milestone 8 design item 4). */
  accepted: OperatorAcceptedFinding[];
  backlogCount: number;
  spentUsd: number;
  budgetUsd: number;
  /** `06-risk/risk.json` (milestone 4 design section 9), or `not_classified` when there is none. */
  risk: "not_classified" | Risk;
  /** `06-risk/risk-gate.json`, when a check was recorded. */
  gate?: RiskGateCheck;
  decision?: MergeDecision;
};

export type ReviewSummaryDeps = {
  store: Pick<TaskStore, "get">;
  runLog: RunLog;
  projects: Pick<ProjectRegistry, "get">;
  host: Pick<ProjectHost, "branchSha" | "diff">;
  pathExists: (path: string) => boolean;
};

/** The data of `apptoria review T-NNNN`: never writes, never takes the task lock. */
export async function reviewSummary(
  deps: ReviewSummaryDeps,
  tenantId: string,
  taskId: string,
  options: { patch?: boolean } = {},
): Promise<ReviewSummary> {
  const record = await deps.store.get(tenantId, taskId);
  if (!record) throw new Error(`Task ${taskId} not found`);
  const ref = { tenantId, taskId };
  const read = (path: string) => deps.runLog.readJson(ref, path).catch(() => undefined);

  const spec = SpecSchema.safeParse(await read(paths.spec));
  const run = RunStateSchema.safeParse(await read("run.json"));
  const ws = run.success ? run.data.workspace : undefined;
  const project = await deps.projects.get({ tenantId, projectId: record.task.projectId });

  let headSha: string | undefined;
  let diff: ReviewSummary["diff"];
  if (ws && project) {
    headSha = await deps.host.branchSha(project, ws.branch).catch(() => undefined);
    if (headSha !== undefined && deps.pathExists(ws.path)) {
      const hostDiff = await deps.host.diff(ws, ws.baseSha).catch(() => undefined);
      if (hostDiff) {
        diff = {
          files: hostDiff.files.map((f) => ({
            path: f.path,
            status: f.status,
            additions: f.additions,
            deletions: f.deletions,
          })),
          additions: hostDiff.files.reduce((sum, f) => sum + f.additions, 0),
          deletions: hostDiff.files.reduce((sum, f) => sum + f.deletions, 0),
          ...(options.patch ? { patch: hostDiff.patch } : {}),
        };
      }
    }
  }

  const lastRound = run.success ? (run.data.reviewRound ?? 1) : 0;
  const rounds: ReviewRound[] = [];
  for (let n = 1; n <= lastRound; n++) {
    const reviews: ReviewRoundEntry[] = [];
    for (const kind of ReviewerKindSchema.options) {
      const parsed = ReviewSchema.safeParse(await read(paths.review(n, kind)));
      if (!parsed.success || parsed.data.round !== n) continue;
      const bySeverity: Partial<Record<Severity, number>> = {};
      for (const f of parsed.data.findings)
        bySeverity[f.severity] = (bySeverity[f.severity] ?? 0) + 1;
      reviews.push({
        reviewer: kind,
        status: parsed.data.status,
        findings: parsed.data.findings.length,
        bySeverity,
      });
    }
    const verdict = VerdictSchema.safeParse(await read(paths.verdict(n)));
    if (reviews.length === 0 && !verdict.success) continue;
    rounds.push({
      round: n,
      reviews,
      ...(verdict.success
        ? {
            verdict: {
              decision: verdict.data.decision,
              decidedBy: verdict.data.decidedBy,
              reasoning: verdict.data.reasoning,
              headSha: verdict.data.headSha,
              changes: verdict.data.changes.length,
            },
          }
        : {}),
    });
  }

  const backlog = (await deps.runLog.readText(ref, paths.backlog).catch(() => undefined)) ?? "";
  const cost = await computeCost(deps.runLog, ref, record.task).catch(() => undefined);
  const decision = MergeDecisionSchema.safeParse(await read(paths.decision));
  const risk = RiskSchema.safeParse(await read(paths.risk));
  const gate = RiskGateCheckSchema.safeParse(await read(paths.riskGate));
  return {
    record,
    ...(spec.success ? { goal: spec.data.goal } : {}),
    acceptanceCriteria: spec.success
      ? spec.data.acceptanceCriteria.map((c) => `${c.id} ${c.text}`)
      : [],
    ...(ws ? { branch: ws.branch, baseRef: ws.baseRef, baseSha: ws.baseSha } : {}),
    ...(headSha !== undefined ? { headSha } : {}),
    ...(diff ? { diff } : {}),
    rounds,
    accepted: parseOperatorAccepted(await read(paths.operatorAccepted)),
    backlogCount: backlog.split("\n").filter((l) => l.trim()).length,
    spentUsd: cost?.totalUsd ?? 0,
    budgetUsd: record.task.budgetUsd,
    risk: risk.success ? risk.data : "not_classified",
    ...(gate.success ? { gate: gate.data } : {}),
    ...(decision.success ? { decision: decision.data } : {}),
  };
}

/** Severities from most to least severe, for a stable order in the output. */
export const SEVERITY_ORDER: readonly Severity[] = SeveritySchema.options;
