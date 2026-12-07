import {
  type Clock,
  type FactoryConfig,
  type Notifier,
  RunEventSchema,
  type RunLog,
  type TaskRecord,
  type TaskStore,
} from "@apptoria/core";
import type { Orchestrator } from "../orchestrator.js";
import { appendEvent } from "../transitions.js";
import { every, HOUR_MS, type HousekeepingJob } from "./housekeeping.js";

/** The `data.kind` of the notice event that records an answer reminder in `events.jsonl`. */
export const ANSWER_REMINDER_KIND = "answer_reminder";

const DAY_MS = 24 * HOUR_MS;

export type StaleWaitDeps = {
  tenantId: string;
  store: Pick<TaskStore, "list">;
  runLog: Pick<RunLog, "readText" | "appendLine">;
  notifier: Notifier;
  clock: Pick<Clock, "now">;
  orchestrator: Pick<Orchestrator, "blockByFactory">;
  limits: Pick<FactoryConfig["limits"], "answerReminderDays" | "answerBlockDays">;
  /** The next commands for a task, the same text as `nextStepHints`. */
  hints?: (record: TaskRecord) => string[];
  log?: (line: string) => void;
};

/** True if `events.jsonl` holds an answer reminder at or after `since` (the current wait). */
async function remindedSince(deps: StaleWaitDeps, record: TaskRecord): Promise<boolean> {
  const text = await deps.runLog.readText(
    { tenantId: record.task.tenantId, taskId: record.task.id },
    "events.jsonl",
  );
  if (!text) return false;
  const since = Date.parse(record.updatedAt);
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: ReturnType<typeof RunEventSchema.safeParse>;
    try {
      parsed = RunEventSchema.safeParse(JSON.parse(line));
    } catch {
      continue;
    }
    if (!parsed.success) continue;
    const e = parsed.data;
    if (e.type !== "notice" || e.data?.kind !== ANSWER_REMINDER_KIND) continue;
    if (Date.parse(e.at) >= since) return true;
  }
  return false;
}

/**
 * Stale waits (design 5.8): each task at `awaiting_answers` that has waited longer than
 * `answerReminderDays` gets one reminder notice per wait, recorded as a `notice` event; one that
 * has waited longer than `answerBlockDays` is blocked by the factory. The wait starts at the
 * task's last state change (`updatedAt`).
 */
export async function checkStaleWaits(
  deps: StaleWaitDeps,
): Promise<{ reminded: string[]; blocked: string[] }> {
  const now = deps.clock.now();
  const { answerReminderDays, answerBlockDays } = deps.limits;
  const reminded: string[] = [];
  const blocked: string[] = [];
  const waiting = await deps.store.list(deps.tenantId, { states: ["awaiting_answers"] });
  for (const record of waiting) {
    const id = record.task.id;
    const waitedMs = now.getTime() - Date.parse(record.updatedAt);
    try {
      if (waitedMs >= answerBlockDays * DAY_MS) {
        const note = `Questionnaire unanswered for ${answerBlockDays} days`;
        const after = await deps.orchestrator.blockByFactory(deps.tenantId, id, note);
        if (after.state === "blocked") {
          blocked.push(id);
          deps.log?.(`Blocked ${id}: ${note}`);
        }
        continue;
      }
      if (waitedMs < answerReminderDays * DAY_MS) continue;
      if (await remindedSince(deps, record)) continue;
      const days = Math.floor(waitedMs / DAY_MS);
      const note = `answer reminder: the questionnaire has waited ${days} days; the task is blocked after ${answerBlockDays} days`;
      await appendEvent(
        deps.runLog,
        record.task,
        {
          type: "notice",
          note,
          data: { kind: ANSWER_REMINDER_KIND, waitedDays: days, blockAfterDays: answerBlockDays },
        },
        () => deps.clock.now(),
      );
      const hints = deps.hints?.(record) ?? [];
      await deps.notifier.notify({
        taskId: id,
        level: "warn",
        message: [`${id} ${note}.`, ...hints].join(" "),
      });
      reminded.push(id);
    } catch (error) {
      deps.log?.(`Stale wait check of ${id} failed: ${(error as Error).message}`);
    }
  }
  return { reminded, blocked };
}

/** The hourly stale-waits job. */
export function staleWaitsJob(deps: StaleWaitDeps): HousekeepingJob {
  return {
    name: "stale waits",
    isDue: every(HOUR_MS),
    run: async () => {
      const { reminded, blocked } = await checkStaleWaits(deps);
      if (reminded.length === 0 && blocked.length === 0) return undefined;
      const parts = [];
      if (reminded.length > 0) parts.push(`reminded ${reminded.join(", ")}`);
      if (blocked.length > 0) parts.push(`blocked ${blocked.join(", ")}`);
      return parts.join("; ");
    },
  };
}
