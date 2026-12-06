import type { Task, TaskRecord, TaskState } from "./task.js";

/** Data needed to create a task. The store assigns the ID. */
export type NewTask = Omit<Task, "id" | "createdAt">;

export type TaskEvent = {
  taskId: string;
  at: string;
  from: TaskState | null;
  to: TaskState;
  note?: string;
};

export type TaskFilter = {
  states?: TaskState[];
  projectId?: string;
};

/**
 * Persistent task state. Phase 1: SQLite. Phase 2+: Postgres. Every query is scoped to one
 * tenant so multi-tenant needs no data migration.
 */
export interface TaskStore {
  create(input: NewTask): Promise<TaskRecord>;
  get(tenantId: string, id: string): Promise<TaskRecord | undefined>;
  list(tenantId: string, filter?: TaskFilter): Promise<TaskRecord[]>;
  /**
   * Moves a task to a new state if it is still in `expected`. Returns the updated record, or
   * `undefined` if another process moved it first.
   */
  transition(
    tenantId: string,
    id: string,
    expected: TaskState,
    to: TaskState,
    note?: string,
  ): Promise<TaskRecord | undefined>;
  events(tenantId: string, id: string): Promise<TaskEvent[]>;
  close(): Promise<void>;
}

/** Hands queued tasks to the orchestrator. One task is never claimed twice. */
export interface TaskQueue {
  /** Atomically moves the oldest queued task (urgent first) to `analyzing` and returns it. */
  claimNext(tenantId: string): Promise<TaskRecord | undefined>;
  /** Number of tasks currently taking factory capacity (not waiting on a human). */
  activeCount(tenantId: string): Promise<number>;
}
