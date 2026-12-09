import {
  type SyncRecord,
  SyncRecordSchema,
  syncSettings,
  type Verdict,
  VerdictSchema,
} from "@apptoria/core";
import { type Ctx, event, moveTask } from "../context.js";
import { paths } from "../handlers/paths.js";
import { readVerdict } from "../handlers/reviewing.js";
import { requireRunState, without, writeRunState } from "../run-state.js";

/**
 * The sync round of a task (milestone 7 design 6.4): `06-risk/sync/round-<round>/sync.json`. A
 * round is a sync round exactly when that file exists.
 */
export async function syncRoundOf(ctx: Ctx, round: number): Promise<SyncRecord | undefined> {
  if (round < 2) return undefined;
  const parsed = SyncRecordSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.sync(round)),
  );
  return parsed.success ? parsed.data : undefined;
}

/** Writes `sync.json` of its round (rewritten at each step of the sync). */
export async function writeSyncRecord(ctx: Ctx, record: SyncRecord): Promise<SyncRecord> {
  const doc = SyncRecordSchema.parse(record);
  await ctx.d.runLog.writeJson(ctx.ref, paths.sync(doc.round), doc, "internal");
  return doc;
}

/** The `sync` field of a gate check for a head that a sync made (design 3.5), or undefined. */
export async function gateSyncField(
  ctx: Ctx,
  round: number,
  headSha: string,
): Promise<
  | {
      n: number;
      round: number;
      kind: SyncRecord["kind"];
      defaultSha: string;
      reviewedHeadSha: string;
    }
  | undefined
> {
  const record = await syncRoundOf(ctx, round - 1);
  if (!record || record.reviewedHeadSha === headSha) return undefined;
  return {
    n: record.n,
    round: record.round,
    kind: record.kind,
    defaultSha: record.defaultSha,
    reviewedHeadSha: record.reviewedHeadSha,
  };
}

/** Thrown when a carried approval is asked for a head the factory did not make. */
export class CarryRefused extends Error {}

/**
 * The carried approval (design 6.5): for a sync with no builder whose head is the commit code
 * made, `verdict-<round + 1>.json` approves that head by rule, with the waived and out-of-scope
 * findings of the reviewed round. The run state moves to the next review round and the task to
 * `risk`, where the head gets its own classification and gate check. Refused (throws) when the
 * sync had a builder or the head differs from `syncedHeadSha`.
 */
export async function carryApproval(
  ctx: Ctx,
  input: {
    record: SyncRecord;
    headSha: string;
    /** An integration whose head has every file of the change as reviewed (design 6.7 step 6). */
    emptyDelta?: boolean;
  },
): Promise<void> {
  const { record, headSha } = input;
  const byCode =
    !record.builder && record.syncedHeadSha !== undefined && record.syncedHeadSha === headSha;
  if (!byCode && !input.emptyDelta) {
    throw new CarryRefused(
      `${ctx.task.id}: an approval is carried only to the head a sync with no builder made (${record.syncedHeadSha ?? "none"}), not ${headSha}`,
    );
  }
  const reviewed = await readVerdict(ctx, record.reviewedRound);
  const next = record.round + 1;
  const verdict: Verdict = VerdictSchema.parse({
    schemaVersion: 1,
    taskId: ctx.task.id,
    round: next,
    headSha,
    decision: "approve",
    decidedBy: "rule",
    changes: [],
    waived: reviewed?.waived ?? [],
    outOfScope: reviewed?.outOfScope ?? [],
    reasoning: `Carried from round ${record.reviewedRound} (head ${record.reviewedHeadSha}): the default branch was merged in, ${byCode ? "no reviewed file changed" : "the integration changed no file of the change"}. Verified again at ${headSha}`,
  });
  await ctx.d.runLog.writeJson(ctx.ref, paths.verdict(next), verdict, "internal");
  await writeSyncRecord(ctx, {
    ...record,
    status: byCode ? "verified" : "integrated",
    finishedAt: ctx.d.now().toISOString(),
  });
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  await writeRunState(ctx.d.runLog, ctx.ref, {
    ...without(state, "fixRound", "lastCiFailure"),
    reviewRound: next,
    attempt: 1,
  });
  const shared = record.shared.filter((s) => s.result !== "refused");
  const what =
    shared.length > 0
      ? ` (${shared.map((s) => `${s.path} ${s.result}${s.detail ? `: ${s.detail}` : ""}`).join("; ")})`
      : "";
  await event(ctx, {
    type: "notice",
    step: "risk",
    note: `Sync ${record.n} verified at ${headSha.slice(0, 12)}; approval carried from round ${record.reviewedRound}`,
    data: { sync: { n: record.n, round: record.round, status: "verified" } },
  });
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `Synced with ${record.defaultBranch} at ${record.defaultSha.slice(0, 7)}${what}. Tests passed. No new review.`,
  });
  await moveTask(
    ctx,
    "verifying",
    "risk",
    `Sync ${record.n} verified; approval carried from round ${record.reviewedRound}`,
  );
}

/**
 * Runs `fn` under the product merge lock (design 6.11), waiting up to `sync.lockWaitMs`. Returns
 * `{ acquired: false }` when another holder kept it. Lock order is always `brain` then `merge`.
 */
export async function mergeUnderLock<T>(
  ctx: Ctx,
  fn: () => Promise<T>,
  waitMs = syncSettings(ctx.d.config).lockWaitMs,
): Promise<{ acquired: true; value: T } | { acquired: false }> {
  const lock = await ctx.d.locks.acquire(
    { tenantId: ctx.task.tenantId, projectId: ctx.task.projectId },
    "merge",
    waitMs,
  );
  if (!lock) return { acquired: false };
  try {
    return { acquired: true, value: await fn() };
  } finally {
    await lock.release();
  }
}
