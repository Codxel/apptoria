import {
  type RunEvent,
  RunEventSchema,
  type RunLog,
  TASK_STATES,
  type Task,
  type TaskRecord,
  type TaskState,
  type TaskStore,
  TERMINAL_STATES,
} from "@apptoria/core";

const EDGES: [TaskState, TaskState][] = [
  // The diagram in docs/task-lifecycle.md.
  ["queued", "analyzing"],
  ["analyzing", "awaiting_answers"],
  ["awaiting_answers", "analyzing"],
  ["analyzing", "plan_ready"],
  ["plan_ready", "plan_review"],
  ["plan_review", "building"],
  ["plan_review", "analyzing"],
  ["plan_review", "cancelled"],
  ["plan_ready", "building"],
  ["building", "verifying"],
  ["verifying", "building"],
  ["verifying", "previewing"],
  ["previewing", "building"],
  ["verifying", "reviewing"],
  ["reviewing", "approving"],
  ["approving", "building"],
  ["approving", "risk"],
  ["risk", "automerge"],
  ["risk", "human_review"],
  ["human_review", "merged"],
  ["human_review", "building"],
  ["automerge", "merged"],
  ["merged", "learning"],
  ["learning", "done"],
  ["blocked", "building"],
  // Milestone 1 additions (design 5.1).
  ["blocked", "analyzing"],
  // Milestone 2 addition (design 8.3): retry a failed review or approval step.
  ["blocked", "reviewing"],
  // Milestone 4 additions (design 7.5): a refused automatic merge waits for the Operator, and a
  // task blocked from risk or automerge resumes at risk.
  ["automerge", "human_review"],
  ["blocked", "risk"],
  // Milestone 6 additions (design 4.1): the last increment and a fix round get a preview too,
  // feedback on a preview goes to the analysis, a plan updated by feedback can find every
  // increment built, and a task blocked while previewing resumes at its verified report.
  ["previewing", "reviewing"],
  ["verifying", "analyzing"],
  ["previewing", "analyzing"],
  ["plan_ready", "reviewing"],
  ["plan_review", "reviewing"],
  ["blocked", "verifying"],
  // Milestone 7 additions (design 4.2): a plan waits for its turn, the turn comes, an invalid
  // plan at build start goes back to the analysis, and the merge-time sync runs from risk.
  ["plan_ready", "awaiting_turn"],
  ["plan_review", "awaiting_turn"],
  ["awaiting_turn", "building"],
  ["building", "analyzing"],
  ["risk", "verifying"],
  ["risk", "building"],
  ["verifying", "risk"],
  ["automerge", "risk"],
  ["human_review", "risk"],
  // Repeat trial of milestone 8: a task with nothing to build closes from the analysis (the
  // request is already satisfied, or the answers want nothing more) or after a build that
  // changed no file.
  ["analyzing", "done"],
  ["verifying", "done"],
];

function buildTable(): Record<TaskState, readonly TaskState[]> {
  const table = Object.fromEntries(TASK_STATES.map((s) => [s, new Set<TaskState>()])) as Record<
    TaskState,
    Set<TaskState>
  >;
  for (const [from, to] of EDGES) table[from].add(to);
  for (const state of TASK_STATES) {
    if (TERMINAL_STATES.has(state)) continue;
    // Any active state may go to blocked, and any non-terminal state may be cancelled.
    if (state !== "blocked") table[state].add("blocked");
    table[state].add("cancelled");
  }
  return Object.fromEntries(
    TASK_STATES.map((s) => [s, Object.freeze([...table[s]])]),
  ) as unknown as Record<TaskState, readonly TaskState[]>;
}

/** Every allowed lifecycle edge. `move()` refuses anything else. */
export const ALLOWED_TRANSITIONS: Readonly<Record<TaskState, readonly TaskState[]>> = Object.freeze(
  buildTable(),
);

export function canTransition(from: TaskState, to: TaskState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

/** Another process moved the task first; the current run must stop. */
export class ConcurrentTransitionError extends Error {
  constructor(taskId: string, expected: TaskState, to: TaskState) {
    super(
      `${taskId} was no longer in ${expected} when moving it to ${to}; another process moved it`,
    );
    this.name = "ConcurrentTransitionError";
  }
}

export type EventInput = Omit<
  RunEvent,
  "schemaVersion" | "at" | "taskId" | "tenantId" | "projectId"
>;

/** Appends one validated line to `events.jsonl`. */
export async function appendEvent(
  runLog: Pick<RunLog, "appendLine">,
  task: Task,
  input: EventInput,
  now: () => Date,
): Promise<void> {
  const event = RunEventSchema.parse({
    schemaVersion: 1,
    at: now().toISOString(),
    taskId: task.id,
    tenantId: task.tenantId,
    projectId: task.projectId,
    ...input,
  });
  await runLog.appendLine(
    { tenantId: task.tenantId, taskId: task.id },
    "events.jsonl",
    JSON.stringify(event),
  );
}

/**
 * Moves a task through `TaskStore.transition` (compare and set on the expected state) and appends
 * the `transition` event. Throws on an edge that is not in `ALLOWED_TRANSITIONS`, and throws
 * `ConcurrentTransitionError` when another process moved the task first.
 */
export async function move(
  deps: { store: TaskStore; runLog: RunLog; now: () => Date },
  task: Task,
  from: TaskState,
  to: TaskState,
  note?: string,
): Promise<TaskRecord> {
  if (!canTransition(from, to)) {
    throw new Error(`Transition ${from} -> ${to} is not allowed`);
  }
  const record = await deps.store.transition(task.tenantId, task.id, from, to, note);
  if (!record) throw new ConcurrentTransitionError(task.id, from, to);
  await appendEvent(
    deps.runLog,
    task,
    { type: "transition", from, to, ...(note !== undefined ? { note } : {}) },
    deps.now,
  );
  return record;
}
