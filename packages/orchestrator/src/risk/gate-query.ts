import {
  BrainDecisionSchema,
  BrainGateCheckSchema,
  brainGateClearsHead,
  GATE_BLOCKER_TEXT,
  gateClearsHead,
  MergeDecisionSchema,
  RiskGateCheckSchema,
  type RiskLevel,
  RiskSchema,
  type RunLog,
  type TaskStore,
} from "@apptoria/core";
import { paths } from "../handlers/paths.js";

/**
 * What `apptoria gate` answers for one task branch a hand merge brings in (milestone 4 design
 * 8.4). Read-only: it reads the task store and the run folder and asks `gateClearsHead`, the
 * same rule every merge path uses.
 */
export type MergeGateAnswer =
  | { allowed: true; taskId: string; branch: string; headSha: string }
  | {
      allowed: false;
      /** Undefined when the branch name carries no task id. */
      taskId?: string;
      branch: string;
      headSha: string;
      why: "unknown_task" | "wrong_project" | "not_classified" | "not_cleared";
      /** The final risk of the latest classification of this head, when there is one. */
      risk?: RiskLevel;
      /** One line, for example `risk high, not approved`. */
      summary: string;
      /** The rule reasons with their paths (never model reasons), at most three. */
      reasons: string[];
    };

export type MergeGateQueryDeps = {
  store: Pick<TaskStore, "get">;
  runLog: Pick<RunLog, "readJson">;
};

/** `factory/brain/T-0007` gives `T-0007` (milestone 5 design 7.7). */
export function taskIdOfBrainBranch(branch: string): string | undefined {
  return /^factory\/brain\/(T-\d{4,})$/.exec(branch)?.[1];
}

/** `factory/T-0007-add-notes-table` gives `T-0007`. */
export function taskIdOfBranch(branch: string): string | undefined {
  return /^factory\/(T-\d{4,})(?:-|$)/.exec(branch)?.[1];
}

async function readParsed<T>(
  runLog: Pick<RunLog, "readJson">,
  ref: { tenantId: string; taskId: string },
  path: string,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
): Promise<T | undefined> {
  const raw = await runLog.readJson(ref, path).catch(() => undefined);
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Whether the tip `headSha` of task branch `branch` may be merged by hand into the default
 * branch of the product `tenantId`/`projectId`: allowed when a successful check or an Operator
 * approval covers exactly this head.
 */
export async function evaluateMergeGate(
  deps: MergeGateQueryDeps,
  input: { tenantId: string; projectId: string; branch: string; headSha: string },
): Promise<MergeGateAnswer> {
  const { branch, headSha } = input;
  const brainTask = taskIdOfBrainBranch(branch);
  const taskId = brainTask ?? taskIdOfBranch(branch);
  const unknown = {
    allowed: false as const,
    branch,
    headSha,
    why: "unknown_task" as const,
    summary: "unknown to this factory data folder",
    reasons: [],
  };
  if (!taskId) return unknown;
  const record = await deps.store.get(input.tenantId, taskId);
  if (!record) return { ...unknown, taskId };
  if (record.task.projectId !== input.projectId) {
    return {
      allowed: false,
      taskId,
      branch,
      headSha,
      why: "wrong_project",
      summary: `belongs to another product (${record.task.projectId}) of this factory data folder`,
      reasons: [],
    };
  }
  const ref = { tenantId: input.tenantId, taskId };
  if (brainTask !== undefined) {
    // A brain change (milestone 5 design 7.7): cleared by the brain gate for either actor.
    const check = await readParsed(deps.runLog, ref, paths.brainGate, BrainGateCheckSchema);
    const decision = await readParsed(deps.runLog, ref, paths.brainDecision, BrainDecisionSchema);
    const cleared = brainGateClearsHead({
      headSha,
      ...(check ? { check } : {}),
      ...(decision ? { decision } : {}),
    });
    if (cleared.allowed) return { allowed: true, taskId, branch, headSha };
    return {
      allowed: false,
      taskId,
      branch,
      headSha,
      why: "not_cleared",
      summary: `brain change of ${taskId}, not approved`,
      reasons: [],
    };
  }
  const check = await readParsed(deps.runLog, ref, paths.riskGate, RiskGateCheckSchema);
  const decision = await readParsed(deps.runLog, ref, paths.decision, MergeDecisionSchema);
  const cleared = gateClearsHead({
    headSha,
    ...(check ? { check } : {}),
    ...(decision ? { decision } : {}),
  });
  if (cleared.allowed) return { allowed: true, taskId, branch, headSha };

  const risk = await readParsed(deps.runLog, ref, paths.risk, RiskSchema);
  const riskOfHead = risk?.headSha === headSha ? risk : undefined;
  const checkOfHead = check?.headSha === headSha ? check : undefined;
  const level = riskOfHead?.final ?? checkOfHead?.risk;
  if (level === undefined) {
    return {
      allowed: false,
      taskId,
      branch,
      headSha,
      why: "not_classified",
      summary: "not classified yet",
      reasons: [],
    };
  }
  const order: RiskLevel[] = ["high", "medium", "low"];
  const hits = [...(riskOfHead?.rules.hits ?? [])].sort(
    (a, b) => order.indexOf(a.level) - order.indexOf(b.level),
  );
  const reasons = hits.slice(0, 3).map((hit) => {
    const reason = hit.reason.trim().replace(/[.\s]+$/, "");
    return hit.files.length > 0 ? `${reason}: ${hit.files.slice(0, 3).join(", ")}` : reason;
  });
  const lowWhy =
    level === "low" && checkOfHead && checkOfHead.blockers.length > 0
      ? `: ${checkOfHead.blockers.map((b) => GATE_BLOCKER_TEXT[b]).join("; ")}`
      : "";
  return {
    allowed: false,
    taskId,
    branch,
    headSha,
    why: "not_cleared",
    risk: level,
    summary: `risk ${level}, not approved${lowWhy}`,
    reasons,
  };
}
