import { RunEventSchema, type TaskRecord, type TaskRef } from "@apptoria/core";
import { TaskLockedError, TurnRefusedError } from "@apptoria/orchestrator";
import type { Composed } from "./compose.js";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { localDateTime } from "./preview-view.js";
import { shortTime } from "./status.js";
import {
  continueAndReport,
  EXIT,
  FOREGROUND_OPTION,
  parse,
  requireTaskId,
  setup,
  UsageError,
} from "./task-command.js";
import {
  entryText,
  fewPaths,
  placeInLine,
  readSharedDropped,
  waitedBehind,
  waitedText,
  waitersOf,
  waitingTurns,
  waitsBehindText,
} from "./turn-view.js";

const USAGE = "apptoria turn [T-NNNN] [--skip [--foreground]] [--json]";

/**
 * `apptoria turn [T-NNNN] [--skip] [--json]` (milestone 7 design 9.1): the line of tasks that wait
 * for a turn on files, one task's claim, and `--skip`, the only way to start a waiting task before
 * its turn. Exit 0 done, 1 usage error or unknown id, 2 refused (the task does not wait, is
 * finished, or another process holds it).
 */
export async function turnCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    skip: { type: "boolean" },
    json: { type: "boolean" },
    ...FOREGROUND_OPTION,
  });
  if (values.skip && positionals.length === 0) {
    throw new UsageError(`Missing the task id: ${USAGE}`);
  }
  if (values.foreground && !values.skip) throw new UsageError("--foreground goes with --skip");
  const id = positionals.length > 0 ? requireTaskId(positionals, USAGE) : undefined;
  if (positionals.length > 1)
    throw new UsageError(`Unexpected argument ${positionals[1]}: ${USAGE}`);
  const { env, app } = await setup(io, false);
  try {
    if (!id) return await listLine(app, io, env.tenantId, Boolean(values.json));
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    if (values.skip) {
      return await skip(app, io, record, env.operator, Boolean(values.foreground));
    }
    return await showTask(app, io, record, Boolean(values.json));
  } finally {
    await app.close();
  }
}

/** `apptoria turn`: per product with a waiting task, the line and the holders someone waits for. */
async function listLine(app: Composed, io: Io, tenantId: string, json: boolean): Promise<number> {
  const open = await app.claims.list(tenantId);
  const waiting = await waitingTurns(app.claims, tenantId);
  if (json) {
    io.out(JSON.stringify({ claims: open, waiting }, null, 2));
    return EXIT.ok;
  }
  if (waiting.length === 0) {
    io.out("No task waits for a turn.");
    return EXIT.ok;
  }
  const now = new Date();
  const states = new Map<string, TaskRecord["state"]>();
  const stateOf = async (taskId: string) => {
    if (!states.has(taskId)) {
      const r = await app.store.get(tenantId, taskId);
      if (r) states.set(taskId, r.state);
    }
    return states.get(taskId);
  };
  const products = [...new Set(waiting.map((w) => w.claim.projectId))];
  for (const projectId of products) {
    const mine = waiting.filter((w) => w.claim.projectId === projectId);
    const holders = open.filter((c) => c.projectId === projectId && c.status === "holding");
    io.out(`${projectId}: ${mine.length} waiting, ${holders.length} holding files`);
    for (const [i, { claim, blockers }] of mine.entries()) {
      const first = blockers[0];
      // Milestone 8 item 31: the same turn sentence as status, with the overlapping files.
      const behind = first
        ? `waits ${waitsBehindText(first, await stateOf(first.taskId))}`
        : `next  ${fewPaths(claim.entries.map(entryText))}`;
      io.out(`${i + 1}  ${claim.taskId}  ${behind}  since ${shortTime(claim.queuedAt, now)}`);
    }
    for (const holder of holders) {
      const n = waitersOf(holder.taskId, mine).length;
      if (n === 0) continue;
      const files = holder.entries.length;
      io.out(
        `${holder.taskId}  ${(await stateOf(holder.taskId)) ?? "unknown"}  holds ${files} file${files === 1 ? "" : "s"}  ${n} task${n === 1 ? "" : "s"} wait${n === 1 ? "s" : ""}`,
      );
    }
  }
  return EXIT.ok;
}

/** `apptoria turn T-NNNN`: where the task stands in the line and which files it expects. */
async function showTask(app: Composed, io: Io, record: TaskRecord, json: boolean): Promise<number> {
  const { task } = record;
  const ref: TaskRef = { tenantId: task.tenantId, taskId: task.id };
  const claim = await app.claims.get(ref);
  const blockers = claim ? await app.claims.blockers(ref) : [];
  const open = await app.claims.list(task.tenantId, { projectId: task.projectId });
  const waiting = (await waitingTurns(app.claims, task.tenantId)).filter(
    (w) => w.claim.projectId === task.projectId,
  );
  if (json) {
    io.out(JSON.stringify({ claim: claim ?? null, blockers }, null, 2));
    return EXIT.ok;
  }
  const prefix = commandPrefix(io.env);
  if (!claim) {
    io.out(`${task.id} has no expected files on record (state ${record.state}).`);
    return EXIT.ok;
  }
  const expected = () => {
    io.out(`Expected files (${claim.entries.length}):`);
    for (const e of claim.entries) {
      io.out(`  ${e.kind === "folder" ? `${entryText(e)}  (folder)` : e.path}`);
    }
  };
  if (claim.status === "released") {
    const what = record.state === "cancelled" ? "cancelled" : "merged";
    io.out(`${task.id} is ${what}; it holds no files.`);
    return EXIT.ok;
  }
  if (claim.status === "waiting") {
    io.out(
      `${task.id} waits for its turn: place ${placeInLine(claim, open)} in line for ${claim.projectId}, since ${localDateTime(claim.queuedAt)}.`,
    );
    for (const b of blockers) {
      const ahead = await app.store.get(task.tenantId, b.taskId);
      io.out(`Behind: ${b.taskId} (${ahead?.state ?? "unknown"}): ${b.paths.join(", ")}`);
    }
    expected();
    const shared = await readSharedDropped(app.runLog, ref);
    if (shared.length > 0) io.out(`Not counted (shared): ${shared.join(", ")}`);
    if (record.state !== "awaiting_turn") {
      io.out(`It builds already (state ${record.state}); a collision is settled when it merges.`);
    } else {
      io.out(`Skip the turn: ${prefix} turn ${task.id} --skip`);
    }
    return EXIT.ok;
  }
  // Holding.
  const events = await readEvents(app, ref);
  const behind = waitedBehind(events);
  const how =
    claim.skippedBy !== undefined
      ? `(turn skipped by ${claim.skippedBy})`
      : behind.length > 0 && claim.turnAt
        ? `(waited ${waitedText(claim.queuedAt, claim.turnAt)} behind ${behind.join(", ")})`
        : "(did not wait)";
  io.out(
    `${task.id} holds its files since ${localDateTime(claim.turnAt ?? claim.queuedAt)} ${how}.`,
  );
  expected();
  const behindIt = waitersOf(task.id, waiting);
  if (behindIt.length > 0) {
    const parts = behindIt.map(
      (w) =>
        `${w.claim.taskId} (${w.blockers.find((b) => b.taskId === task.id)?.paths.join(", ") ?? ""})`,
    );
    io.out(`Waiting behind it: ${parts.join(", ")}`);
  }
  if (record.state === "awaiting_turn") {
    // A crash between the turn and the move (design 11): resume finishes it.
    io.out(`Its turn came but it did not move yet. Continue: ${prefix} resume ${task.id}`);
  }
  return EXIT.ok;
}

async function readEvents(app: Composed, ref: TaskRef) {
  const text = (await app.runLog.readText(ref, "events.jsonl").catch(() => undefined)) ?? "";
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .flatMap((l) => {
      try {
        const parsed = RunEventSchema.safeParse(JSON.parse(l));
        return parsed.success ? [parsed.data] : [];
      } catch {
        return [];
      }
    });
}

/** `apptoria turn T-NNNN --skip` (design 5.7): the Operator starts a waiting task now. */
async function skip(
  app: Composed,
  io: Io,
  record: TaskRecord,
  by: string,
  foreground: boolean,
): Promise<number> {
  const id = record.task.id;
  let result: Awaited<ReturnType<Composed["orchestrator"]["skipTurn"]>>;
  try {
    result = await app.orchestrator.skipTurn(record.task.tenantId, id, by);
  } catch (error) {
    if (error instanceof TurnRefusedError) {
      io.err(error.message);
      return EXIT.blocked;
    }
    if (error instanceof TaskLockedError) {
      io.err(`${id} is being moved by another process. Try again.`);
      return EXIT.blocked;
    }
    throw error;
  }
  const first = result.behind[0];
  const was = first
    ? ` It was behind ${first}${result.paths.length > 0 ? ` (${result.paths.join(", ")})` : ""}.`
    : "";
  io.out(
    `Turn of ${id} skipped by ${result.skippedBy}.${was} It starts now from the current default branch; a collision is settled when the second of the two merges.`,
  );
  return await continueAndReport(app, io, record.task.tenantId, id, { foreground });
}
