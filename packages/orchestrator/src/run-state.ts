import {
  type RunLog,
  type RunState,
  RunStateSchema,
  type Task,
  type TaskRef,
} from "@apptoria/core";

export const RUN_STATE_PATH = "run.json";

/** The cursor of a task that has not started analysis. */
export function initialRunState(task: Task): RunState {
  return {
    schemaVersion: 1,
    taskId: task.id,
    tenantId: task.tenantId,
    projectId: task.projectId,
    round: 0,
    roundStatus: "none",
    planVersion: 0,
    incrementIndex: 0,
    attempt: 1,
  };
}

export async function readRunState(runLog: RunLog, ref: TaskRef): Promise<RunState | undefined> {
  const raw = await runLog.readJson(ref, RUN_STATE_PATH);
  return raw === undefined ? undefined : RunStateSchema.parse(raw);
}

/** Reads `run.json`, failing loudly when it is missing (every created task has one). */
export async function requireRunState(runLog: RunLog, ref: TaskRef): Promise<RunState> {
  const state = await readRunState(runLog, ref);
  if (!state) throw new Error(`${ref.taskId} has no run.json; the run folder is incomplete`);
  return state;
}

export async function writeRunState(runLog: RunLog, ref: TaskRef, state: RunState): Promise<void> {
  await runLog.writeJson(ref, RUN_STATE_PATH, RunStateSchema.parse(state), "internal");
}

/** Read, change, validate, and write `run.json`. Returns the new state. */
export async function updateRunState(
  runLog: RunLog,
  ref: TaskRef,
  change: (state: RunState) => RunState,
): Promise<RunState> {
  const next = change(await requireRunState(runLog, ref));
  await writeRunState(runLog, ref, next);
  return next;
}

/** Copy of a run state without the given optional keys (exactOptionalPropertyTypes friendly). */
export function without<K extends keyof RunState>(state: RunState, ...keys: K[]): RunState {
  const copy = { ...state };
  for (const key of keys) delete copy[key];
  return copy;
}
