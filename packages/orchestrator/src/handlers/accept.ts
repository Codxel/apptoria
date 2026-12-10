import {
  acceptedInRound,
  acceptRefusal,
  everyChangeAccepted,
  type Finding,
  OperatorAcceptedFileSchema,
  type OperatorAcceptedFinding,
  parseOperatorAccepted,
  type Review,
  type ReviewerKind,
  ReviewerKindSchema,
  ReviewSchema,
  type RunLog,
  RunStateSchema,
  type TaskRecord,
  type TaskRef,
  type TaskState,
  type Verdict,
  VerdictSchema,
} from "@apptoria/core";
import { type Ctx, ensureWorkspace, event, moveTask } from "../context.js";
import { readAccepted } from "../operator.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { paths } from "./paths.js";

/**
 * `apptoria accept` (milestone 8 design item 4): the Operator accepts review findings with a
 * reason. An accepted finding is closed for the rest of the task.
 */

/** States in which the Operator may accept findings: blocked, or waiting for merge approval. */
export const ACCEPT_STATES: ReadonlySet<TaskState> = new Set(["blocked", "human_review"]);

/** A refusal of `accept`: nothing was written. */
export class AcceptRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AcceptRefusedError";
  }
}

/** One finding of the latest review round, with its acceptance when there is one. */
export type ListedFinding = Finding & {
  reviewer: ReviewerKind;
  accepted?: OperatorAcceptedFinding;
  /** Why it cannot be accepted, when it cannot. */
  refusal?: string;
};

/** The latest review round of a task and its findings (read-only; no lock). */
export type FindingList = {
  round: number;
  headSha?: string;
  findings: ListedFinding[];
  /** The verdict of that round, when there is one. */
  verdict?: Verdict;
};

async function reviewsOf(runLog: RunLog, ref: TaskRef, round: number): Promise<Review[]> {
  const out: Review[] = [];
  for (const kind of ReviewerKindSchema.options) {
    const parsed = ReviewSchema.safeParse(
      await runLog.readJson(ref, paths.review(round, kind)).catch(() => undefined),
    );
    if (parsed.success && parsed.data.round === round) out.push(parsed.data);
  }
  return out;
}

/**
 * The findings of the latest review round that has reviews, with the accepted ones marked.
 * Undefined when the task has no review yet.
 */
export async function listFindings(runLog: RunLog, ref: TaskRef): Promise<FindingList | undefined> {
  const run = RunStateSchema.safeParse(
    await runLog.readJson(ref, "run.json").catch(() => undefined),
  );
  const from = run.success ? (run.data.reviewRound ?? 1) : 1;
  const records = parseOperatorAccepted(
    await runLog.readJson(ref, paths.operatorAccepted).catch(() => undefined),
  );
  for (let round = from; round >= 1; round--) {
    const reviews = await reviewsOf(runLog, ref, round);
    if (reviews.length === 0) continue;
    const accepted = acceptedInRound(reviews, round, records);
    const verdict = VerdictSchema.safeParse(
      await runLog.readJson(ref, paths.verdict(round)).catch(() => undefined),
    );
    const findings = reviews.flatMap((r) =>
      r.findings.map((f): ListedFinding => {
        const record = accepted.get(f.id);
        const refusal = acceptRefusal(f, r.reviewer);
        return {
          ...f,
          reviewer: r.reviewer,
          ...(record ? { accepted: record } : {}),
          ...(refusal ? { refusal } : {}),
        };
      }),
    );
    return {
      round,
      ...(reviews[0] ? { headSha: reviews[0].headSha } : {}),
      findings,
      ...(verdict.success ? { verdict: verdict.data } : {}),
    };
  }
  return undefined;
}

export type AcceptInput = { findingIds: string[]; reason: string; acceptedBy: string };

/** What `accept` did. */
export type AcceptResult = {
  round: number;
  /** Records written now. */
  accepted: OperatorAcceptedFinding[];
  /** Ids given that were already accepted. */
  already: string[];
  /** Changes of the current verdict that are still open. */
  remaining: string[];
  /** True when the task moved on (blocked to reviewing). */
  moved: boolean;
  /** Why it did not move, when it is blocked and stays blocked. */
  stayReason?: string;
  record: TaskRecord;
};

/**
 * Records the accepted findings and, when every change the current verdict asked for is accepted,
 * moves a blocked task on the same way `resume` retries a review round (`blocked -> reviewing`):
 * the reviews and the verdict of the round are reused, so no model is called before the verdict
 * becomes an approval. Throws `AcceptRefusedError` with nothing written for a wrong state, an
 * unknown id, or a critical security finding.
 */
export async function acceptNow(
  ctx: Ctx,
  record: TaskRecord,
  input: AcceptInput,
): Promise<AcceptResult> {
  const id = ctx.task.id;
  if (!ACCEPT_STATES.has(record.state)) {
    throw new AcceptRefusedError(
      `${id} is ${record.state}; findings can be accepted only while it is blocked or waits for your review`,
    );
  }
  const reason = input.reason.trim();
  if (reason === "") throw new AcceptRefusedError("Accepting a finding needs a reason");
  const list = await listFindings(ctx.d.runLog, ctx.ref);
  if (!list) throw new AcceptRefusedError(`${id} has no review yet; there is nothing to accept`);
  const byId = new Map(list.findings.map((f) => [f.id, f]));
  const unknown = input.findingIds.filter((f) => !byId.has(f));
  if (unknown.length > 0) {
    const known = list.findings.map((f) => f.id).join(", ") || "none";
    throw new AcceptRefusedError(
      `Not a finding of review round ${list.round}: ${unknown.join(", ")}. Findings of that round: ${known}`,
    );
  }
  const refused = input.findingIds.flatMap((f) => {
    const refusal = byId.get(f)?.refusal;
    return refusal ? [`${f}: ${refusal}`] : [];
  });
  if (refused.length > 0) throw new AcceptRefusedError(refused.join("\n"));

  const existing = await readAccepted(ctx);
  const now = ctx.d.now().toISOString();
  const already: string[] = [];
  const fresh: OperatorAcceptedFinding[] = [];
  for (const findingId of [...new Set(input.findingIds)]) {
    const f = byId.get(findingId) as ListedFinding;
    if (f.accepted) {
      already.push(findingId);
      continue;
    }
    fresh.push({
      findingId,
      reason,
      acceptedAt: now,
      acceptedBy: input.acceptedBy,
      round: list.round,
      headSha: list.headSha ?? "",
      reviewer: f.reviewer,
      severity: f.severity,
      title: f.title,
      ...(f.file !== undefined ? { file: f.file } : {}),
      ...(f.category !== undefined ? { category: f.category } : {}),
    });
  }
  const all = [...existing, ...fresh];
  if (fresh.length > 0) {
    await ctx.d.runLog.writeJson(
      ctx.ref,
      paths.operatorAccepted,
      OperatorAcceptedFileSchema.parse(all),
      "internal",
    );
    for (const r of fresh) {
      await event(ctx, {
        type: "operator.accepted_finding",
        step: "approve",
        note: `${r.findingId} accepted by ${r.acceptedBy}: ${reason}`,
        data: { findingId: r.findingId, round: r.round, reason, acceptedBy: r.acceptedBy },
      });
    }
  }

  const reviews = await reviewsOf(ctx.d.runLog, ctx.ref, list.round);
  const acceptedMap = acceptedInRound(reviews, list.round, all);
  const verdict = list.verdict;
  const remaining =
    verdict?.decision === "changes_requested"
      ? verdict.changes
          .filter((c) => c.findingId === undefined || !acceptedMap.has(c.findingId))
          .map((c) => c.findingId ?? c.instruction)
      : [];
  const base = { round: list.round, accepted: fresh, already, remaining };
  if (record.state !== "blocked") return { ...base, moved: false, record };

  const stay = async (stayReason: string): Promise<AcceptResult> => ({
    ...base,
    moved: false,
    stayReason,
    record: (await ctx.d.store.get(ctx.task.tenantId, id)) ?? record,
  });
  if (!verdict || !everyChangeAccepted(verdict, acceptedMap)) {
    return stay(
      verdict?.decision === "changes_requested"
        ? "other requested changes are still open"
        : `review round ${list.round} has no verdict that requests changes`,
    );
  }
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const from = state.blockedFrom;
  if (from === "building" || from === "verifying") {
    if (state.fixRound !== list.round) {
      return stay(`the task is blocked in another unit than the fix of round ${list.round}`);
    }
    const { ws } = await ensureWorkspace(ctx);
    const head = await ctx.d.host.head(ws);
    if (head.sha !== verdict.headSha || !head.clean) {
      return stay("the branch changed since that review; resume it to review the new commits");
    }
  } else if (from !== "reviewing" && from !== "approving") {
    return stay(`the task is blocked while ${from ?? "unknown"}`);
  }
  // The reviews and the verdict of the round are reused; approving settles the verdict by rule.
  await writeRunState(ctx.d.runLog, ctx.ref, {
    ...without(state, "blockedFrom", "fixRound", "lastCiFailure"),
    reviewRound: list.round,
    attempt: 1,
  });
  await moveTask(
    ctx,
    "blocked",
    "reviewing",
    `Every requested change of round ${list.round} was accepted by the Operator`,
  );
  return {
    ...base,
    moved: true,
    record: (await ctx.d.store.get(ctx.task.tenantId, id)) ?? record,
  };
}
