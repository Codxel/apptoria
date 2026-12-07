import type { BrainLayer } from "./analysis.js";
import type { Audience } from "./audience.js";
import type { ApprovalReason } from "./plan.js";
import type { Answer, InternalQuestionnaire } from "./questionnaire.js";
import type { ScreenshotSkipCode } from "./review-bundle.js";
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

// Milestone 1 ports.

export type ProjectRef = { tenantId: string; projectId: string };

/** A product. `location` is a local path in phase 1 and can be a repo URL later. */
export type Project = ProjectRef & { location: string; createdAt: string };

export interface ProjectRegistry {
  /** Throws if the ID is already registered with another location. */
  upsert(project: Omit<Project, "createdAt">): Promise<Project>;
  get(ref: ProjectRef): Promise<Project | undefined>;
}

export type Workspace = { path: string; branch: string; baseRef: string; baseSha: string };

/** Where product code lives. Phase 1: local git repos. Phase 2+: GitHub. */
export interface ProjectHost {
  /** Throws if the location is not a git repo with at least one commit. */
  inspect(project: Project): Promise<{ defaultBranch: string; headSha: string }>;
  /** Creates the task worktree and branch, or returns them if they exist. */
  ensureWorkspace(project: Project, input: { taskId: string; branch: string }): Promise<Workspace>;
  head(ws: Workspace): Promise<{ sha: string; clean: boolean; dirtyFiles: string[] }>;
  commitsSince(ws: Workspace, sinceSha: string): Promise<{ sha: string; subject: string }[]>;
  changedFiles(ws: Workspace, fromSha: string): Promise<string[]>;
  readFileAt(project: Project, ref: string, path: string): Promise<string | undefined>;
  branchSha(project: Project, branch: string): Promise<string | undefined>;
  /** The patch and changed files from `fromSha` to HEAD of the workspace. */
  diff(
    ws: Workspace,
    fromSha: string,
  ): Promise<{
    patch: string;
    files: {
      path: string;
      status: "added" | "modified" | "deleted" | "renamed";
      additions: number;
      deletions: number;
      binary: boolean;
    }[];
  }>;
  removeWorkspace(
    project: Project,
    ws: Workspace,
    options: { deleteBranchIfEmpty: boolean },
  ): Promise<void>;
}

export type TaskRef = { tenantId: string; taskId: string };

/** The audit log for one task. Phase 1: files under `<home>/runs/<task-id>/`. */
export interface RunLog {
  writeJson(ref: TaskRef, path: string, value: unknown, audience: Audience): Promise<void>;
  writeText(ref: TaskRef, path: string, text: string, audience: Audience): Promise<void>;
  writeBytes(ref: TaskRef, path: string, bytes: Uint8Array, audience: Audience): Promise<void>;
  readJson(ref: TaskRef, path: string): Promise<unknown | undefined>;
  readText(ref: TaskRef, path: string): Promise<string | undefined>;
  appendLine(ref: TaskRef, path: string, line: string): Promise<void>;
  /** Relative paths under the prefix, with forward slashes. */
  list(ref: TaskRef, prefix: string): Promise<string[]>;
  /**
   * Absolute local folder for agents that read artifacts as files. Undefined when the log is not
   * on local disk.
   */
  localDir(ref: TaskRef, prefix: string): Promise<string | undefined>;
  /** Undefined if another live process holds the lock. */
  acquireLock(ref: TaskRef): Promise<{ release(): Promise<void> } | undefined>;
}

export type BrainDoc = { layer: BrainLayer; path: string; text: string };
export type BrainDecision = {
  layer: BrainLayer;
  path: string;
  id: string;
  title: string;
  status: string;
  tags: string[];
  decision: string;
};
export type BrainSnapshot = {
  core: BrainDoc[];
  decisions: BrainDecision[];
  others: { layer: BrainLayer; path: string }[];
};
export type BrainRoots = { factoryBrainDir: string; projectRoot: string };
/** One Markdown entry of either brain layer, for the brain tools. */
export type BrainEntry = {
  layer: BrainLayer;
  path: string;
  title: string;
  status?: string;
  tags: string[];
  text: string;
};

export interface BrainReader {
  snapshot(roots: BrainRoots): Promise<BrainSnapshot>;
  exists(roots: BrainRoots, layer: BrainLayer, path: string): Promise<boolean>;
  /** Every Markdown entry of both layers. */
  entries(roots: BrainRoots): Promise<BrainEntry[]>;
}

export type CommandResult = {
  exitCode: number | null;
  output: string;
  durationMs: number;
  timedOut: boolean;
};

export interface CommandRunner {
  run(input: {
    cwd: string;
    command: string;
    timeoutMs: number;
    env?: Record<string, string>;
  }): Promise<CommandResult>;
}

export type QuestionnaireReply =
  | { kind: "answered"; answers: Answer[]; unanswered: string[] }
  | { kind: "deferred" };

export type PlanReply =
  | { kind: "decided"; decision: "approved" | "refine" | "cancelled"; comments?: string }
  | { kind: "deferred" };

/**
 * How questions and plans reach the requester. The terminal answers right away; a portal or the
 * Operator relaying a Client always defers, and answers come back through the orchestrator.
 */
export interface RequesterChannel {
  askQuestionnaire(input: {
    task: Task;
    questionnaire: InternalQuestionnaire;
  }): Promise<QuestionnaireReply>;
  reviewPlan(input: {
    task: Task;
    planInternalMd: string;
    approval: { required: boolean; reasons: ApprovalReason[] };
  }): Promise<PlanReply>;
}

export type ScreenshotCapture =
  | {
      status: "captured";
      shots: { page: string; viewport: "desktop" | "mobile"; url: string; png: Uint8Array }[];
      problems: string[];
    }
  | { status: "skipped"; code: ScreenshotSkipCode; reason: string };

/** Screenshots of the product UI for the ui and ux reviewers. Never throws for environment problems. */
export interface ScreenshotCapturer {
  capture(input: {
    cwd: string;
    start: string;
    baseUrl: string;
    pages: { name: string; path: string }[];
    readyTimeoutMs: number;
    signal?: AbortSignal;
  }): Promise<ScreenshotCapture>;
}

export interface Notifier {
  notify(n: { taskId: string; level: "info" | "warn" | "blocked"; message: string }): Promise<void>;
}
