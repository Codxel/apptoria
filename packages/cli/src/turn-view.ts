import {
  type ClaimBlocker,
  type ClaimEntry,
  ClaimFileSchema,
  type FileClaim,
  type FileClaimStore,
  type ReviewBundle,
  ReviewBundleSchema,
  type RunEvent,
  type RunLog,
  type RunState,
  type SyncRecord,
  SyncRecordSchema,
  type TaskRecord,
  type TaskRef,
  type TaskState,
  type TurnStart,
  TurnStartSchema,
} from "@apptoria/core";
import { RUN_PATHS } from "@apptoria/orchestrator";
import { shortTime } from "./status.js";

/**
 * File turns and syncs as the CLI shows them (milestone 7 design 9.1 and 9.2): pure renderers
 * over the claim rows and the run folder records, plus the readers that collect them.
 */

/** A task that waits for its turn, with what makes it wait now. */
export type WaitingTurn = {
  claim: FileClaim;
  blockers: ClaimBlocker[];
};

/** States of a task ahead that wait on the Operator (design 9.2: "waits for you"). */
const WAITS_ON_OPERATOR: ReadonlySet<TaskState> = new Set([
  "human_review",
  "plan_review",
  "awaiting_answers",
  "blocked",
]);

/** `src/api/` for a folder entry, the path for a file. */
export function entryText(entry: Pick<ClaimEntry, "path" | "kind">): string {
  return entry.kind === "folder" ? `${entry.path.replace(/\/+$/, "")}/` : entry.path;
}

/** At most `max` paths, then `(+n more)`. */
export function fewPaths(paths: readonly string[], max = 2): string {
  const shown = paths.slice(0, max).join(", ");
  return paths.length > max ? `${shown} (+${paths.length - max} more)` : shown;
}

/** The waiting rows of the tenant with their blockers, in line order. */
export async function waitingTurns(
  claims: Pick<FileClaimStore, "list" | "blockers">,
  tenantId: string,
): Promise<WaitingTurn[]> {
  const rows = await claims.list(tenantId, { statuses: ["waiting"] });
  const out: WaitingTurn[] = [];
  for (const claim of rows) {
    out.push({
      claim,
      blockers: await claims.blockers({ tenantId: claim.tenantId, taskId: claim.taskId }),
    });
  }
  return out;
}

/** How many waiting tasks have this task among their blockers. */
export function waitersOf(taskId: string, waiting: readonly WaitingTurn[]): WaitingTurn[] {
  return waiting.filter((w) => w.blockers.some((b) => b.taskId === taskId));
}

/** `T-0041 (human_review, waits for you)` or `T-0041 (reviewing)`. */
export function aheadText(taskId: string, state: TaskState | undefined): string {
  if (!state) return taskId;
  return WAITS_ON_OPERATOR.has(state)
    ? `${taskId} (${state}, waits for you)`
    : `${taskId} (${state})`;
}

/**
 * Milestone 8 item 31: the one sentence about whom a task waits behind and for which files, used
 * by every view: `behind T-0041 (human_review, waits for you) for src/a.ts, src/b.ts`. The files
 * are this task's files that overlap the blocker's claim, from the live line.
 */
export function waitsBehindText(
  blocker: { taskId: string; paths: readonly string[] },
  state: TaskState | undefined,
): string {
  return `behind ${aheadText(blocker.taskId, state)} for ${fewPaths(blocker.paths)}`;
}

/**
 * The `Waiting for a turn (n)` block of `apptoria status` (design 9.2): one line per waiting task
 * with the first task ahead, the common paths (at most two), and since when. Empty when nothing
 * waits.
 */
export function renderWaitingForTurn(
  waiting: readonly WaitingTurn[],
  stateOf: (taskId: string) => TaskState | undefined,
  now: Date,
): string[] {
  if (waiting.length === 0) return [];
  const lines = ["", `Waiting for a turn (${waiting.length})`];
  for (const { claim, blockers } of waiting) {
    const first = blockers[0];
    const behind = first ? waitsBehindText(first, stateOf(first.taskId)) : "next";
    lines.push(
      `  ${claim.taskId}  ${claim.projectId}  ${behind}  since ${shortTime(claim.queuedAt, now)}`,
    );
  }
  return lines;
}

/** The `  [2 tasks wait for its files]` suffix of a task in `Waiting for you`, or empty. */
export function waitersSuffix(taskId: string, waiting: readonly WaitingTurn[]): string {
  const n = waitersOf(taskId, waiting).length;
  if (n === 0) return "";
  return `  [${n} task${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""} for its files]`;
}

/** The place of a waiting row among the waiting rows of its product, from 1. */
export function placeInLine(claim: FileClaim, open: readonly FileClaim[]): number {
  const ahead = open.filter(
    (c) => c.projectId === claim.projectId && c.status === "waiting" && c.seq < claim.seq,
  );
  return ahead.length + 1;
}

/** How long a task waited: `6 min`, or `less than a minute`. */
export function waitedText(from: string, to: string): string {
  const minutes = Math.round((Date.parse(to) - Date.parse(from)) / 60_000);
  return minutes < 1 ? "less than a minute" : `${minutes} min`;
}

/** The tasks a row waited behind, from its `turn` events (the first `waiting` event). */
export function waitedBehind(events: readonly RunEvent[]): string[] {
  for (const e of events) {
    if (e.type !== "turn" || e.data?.status !== "waiting") continue;
    const behind = e.data.behind;
    if (Array.isArray(behind)) return behind.filter((b): b is string => typeof b === "string");
  }
  return [];
}

/** The `Turn:` value of `status T-NNNN` (design 9.2), without the label. */
export function turnText(input: {
  claim: FileClaim;
  open: readonly FileClaim[];
  blockers: readonly ClaimBlocker[];
  behind: readonly string[];
  now: Date;
  stateOf?: (taskId: string) => TaskState | undefined;
}): string {
  const { claim, now } = input;
  if (claim.status === "waiting") {
    const first = input.blockers[0];
    const behind = first ? `, ${waitsBehindText(first, input.stateOf?.(first.taskId))}` : "";
    return `waiting, place ${placeInLine(claim, input.open)} in line for ${claim.projectId}${behind}`;
  }
  const held =
    claim.skippedBy !== undefined
      ? `skipped by ${claim.skippedBy}${claim.skippedAt ? ` at ${shortTime(claim.skippedAt, now)}` : ""}`
      : input.behind.length > 0 && claim.turnAt
        ? `started ${shortTime(claim.turnAt, now)} after ${waitedText(claim.queuedAt, claim.turnAt)} behind ${input.behind.join(", ")}`
        : "did not wait";
  if (claim.status === "released") {
    return `${held}; files released (${claim.releaseReason ?? "released"})`;
  }
  return held;
}

/** `Expected files (4): src/cart.ts, src/api/ (folder), ...`, at most 8, then where to see all. */
export function expectedFilesLine(
  entries: readonly Pick<ClaimEntry, "path" | "kind">[],
  more: string,
): string {
  const shown = entries
    .slice(0, 8)
    .map((e) => (e.kind === "folder" ? `${entryText(e)} (folder)` : e.path));
  const rest = entries.length > 8 ? ` (+${entries.length - 8} more): ${more}` : "";
  return `Expected files (${entries.length}): ${shown.join(", ")}${rest}`;
}

/** The `Build start:` line from `01-spec/turn.json` (design 9.2). */
export function buildStartLine(turn: TurnStart): string {
  if (turn.invalid.length > 0) {
    return `Build start: the plan no longer fit (${turn.invalid[0]}); planned again`;
  }
  const sha = turn.startBaseSha.slice(0, 7);
  if (!turn.refreshed) return `Build start: default branch at ${sha}, unchanged since the plan`;
  const n = turn.changed.length;
  if (n === 0)
    return `Build start: default branch at ${sha}, no expected file changed since the plan`;
  const note = turn.note.written ? ` (note: ${RUN_PATHS.turnNote})` : "";
  return `Build start: default branch at ${sha}, ${n} expected file${n === 1 ? "" : "s"} changed since the plan${note}`;
}

/** What the shared-file part of a sync did, in words: `package.json: added ...`, `lockfile regenerated`. */
function sharedText(record: SyncRecord): string[] {
  const parts: string[] = [];
  for (const s of record.shared) {
    if (s.result === "regenerated") parts.push(`${s.path} regenerated`);
    else if (s.result === "combined") parts.push(`${s.path}${s.detail ? `: ${s.detail}` : ""}`);
    else parts.push(`${s.path} not combined${s.detail ? `: ${s.detail}` : ""}`);
  }
  return parts;
}

/** One `Sync n (round R): ...` line per sync record (design 9.2). */
export function syncLine(record: SyncRecord): string {
  const head = `Sync ${record.n} (round ${record.round})`;
  const shared = sharedText(record);
  if (record.builder || record.kind === "integrate") {
    const files =
      record.conflicts.length > 0
        ? record.conflicts
        : record.common.length > 0
          ? record.common
          : record.shared.filter((s) => s.result === "refused").map((s) => s.path);
    const done = record.status === "integrated" ? "; integrated, reviewed again" : "";
    return `${head}: needs the builder (${record.integrateReason ?? "common_files"}): ${fewPaths(files, 5) || "see the sync record"}${done}`;
  }
  const what =
    record.kind === "shared"
      ? `shared files combined (${shared.join(", ")})`
      : `merged ${record.defaultBranch} at ${record.defaultSha.slice(0, 7)}, no common file`;
  const progress =
    record.status === "verified"
      ? ", tests passed, approval carried"
      : record.status === "abandoned"
        ? ", abandoned"
        : `, ${record.status === "started" ? "started" : "verifying"}`;
  return `${head}: ${what}${progress}`;
}

/** The sync records of a task, oldest first: one per sync round on disk. */
export async function readSyncRecords(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
  run: Pick<RunState, "reviewRound" | "syncCount"> | undefined,
): Promise<SyncRecord[]> {
  const records: SyncRecord[] = [];
  if (!run || !(run.syncCount && run.syncCount > 0)) return records;
  const last = (run.reviewRound ?? 1) + 2;
  for (let round = 2; round <= last; round++) {
    const parsed = SyncRecordSchema.safeParse(
      await runLog.readJson(ref, RUN_PATHS.sync(round)).catch(() => undefined),
    );
    if (parsed.success) records.push(parsed.data);
  }
  return records;
}

/** `01-spec/turn.json`, when the build start recorded one. */
export async function readTurnStart(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
): Promise<TurnStart | undefined> {
  const parsed = TurnStartSchema.safeParse(
    await runLog.readJson(ref, RUN_PATHS.turn).catch(() => undefined),
  );
  return parsed.success ? parsed.data : undefined;
}

/** The plan's entries as `01-spec/claim.json` recorded them, when there is no claim row. */
export async function readClaimFileEntries(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
): Promise<ClaimEntry[] | undefined> {
  const parsed = ClaimFileSchema.safeParse(
    await runLog.readJson(ref, RUN_PATHS.claim).catch(() => undefined),
  );
  return parsed.success ? parsed.data.entries : undefined;
}

/** `01-spec/claim.json`'s shared files that the plan named and that hold nothing. */
export async function readSharedDropped(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
): Promise<string[]> {
  const parsed = ClaimFileSchema.safeParse(
    await runLog.readJson(ref, RUN_PATHS.claim).catch(() => undefined),
  );
  if (!parsed.success) return [];
  return parsed.data.dropped.filter((d) => d.reason === "shared_file").map((d) => d.path);
}

/**
 * The turn and sync lines of `apptoria status T-NNNN` (design 9.2), placed after `Branch:`:
 * expected files, `Turn:`, `Build start:`, one line per sync with the count against the limit,
 * and the Operator's approval that waits for a sync.
 */
export function turnDetailLines(input: {
  record: TaskRecord;
  run?: RunState;
  claim?: FileClaim;
  open: readonly FileClaim[];
  blockers: readonly ClaimBlocker[];
  events: readonly RunEvent[];
  entries?: readonly ClaimEntry[];
  turn?: TurnStart;
  syncs: readonly SyncRecord[];
  maxSyncs: number;
  prefix: string;
  now: Date;
}): string[] {
  const lines: string[] = [];
  const id = input.record.task.id;
  const entries = input.claim?.entries ?? input.entries;
  if (entries && entries.length > 0) {
    lines.push(expectedFilesLine(entries, `${input.prefix} turn ${id}`));
  }
  if (input.claim) {
    lines.push(
      `Turn: ${turnText({
        claim: input.claim,
        open: input.open,
        blockers: input.blockers,
        behind: waitedBehind(input.events),
        now: input.now,
      })}`,
    );
  }
  if (input.turn) lines.push(buildStartLine(input.turn));
  for (const record of input.syncs) lines.push(syncLine(record));
  const count = input.run?.syncCount ?? 0;
  if (count > 0) lines.push(`Syncs: ${count} of at most ${input.maxSyncs}`);
  const pending = input.run?.pendingApproval;
  if (pending) {
    lines.push(
      `Approved by ${pending.decidedBy} at ${shortTime(pending.decidedAt, input.now)}; merges after the sync`,
    );
  }
  return lines;
}

/** The review bundle of a round, when it was written. */
export async function readBundle(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
  round: number,
): Promise<ReviewBundle | undefined> {
  const parsed = ReviewBundleSchema.safeParse(
    await runLog.readJson(ref, RUN_PATHS.reviewBundle(round)).catch(() => undefined),
  );
  return parsed.success ? parsed.data : undefined;
}

/** `Review round 3 covered 2 of 7 files: the ones that changed since round 1` (design 9.2). */
export function scopedRoundLine(round: number, bundle: ReviewBundle): string | undefined {
  const scope = bundle.scope;
  if (!scope) return undefined;
  const kept = bundle.files.length;
  return `Review round ${round} covered ${kept} of ${kept + scope.unchangedFiles} files: the ones that changed since round ${scope.reviewedRound}`;
}
