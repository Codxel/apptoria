import type { BrainLayer } from "./analysis.js";
import type { Audience } from "./audience.js";
import type { EntryKind, EntryLevel, EntryStatus } from "./brain-change.js";
import type { CostFilter, CostQuery, CostRow, SpendEntry } from "./cost.js";
import type { FailureClass, FailureRecord } from "./failure-record.js";
import type { IntakeItem, IntakeUpdate } from "./intake.js";
import type { ApprovalReason } from "./plan.js";
import type {
  NewPreview,
  PreviewDesired,
  PreviewFailureReason,
  PreviewPatch,
  PreviewRow,
  PreviewStatus,
} from "./preview.js";
import type { Answer, InternalQuestionnaire } from "./questionnaire.js";
import type { ScreenshotSkipCode } from "./review-bundle.js";
import type { Lease, LeaseOutcome, RunnerInfo, WorkerExit } from "./runner.js";
import type { Task, TaskRecord, TaskSource, TaskState } from "./task.js";
import type { ClaimBlocker, ClaimEntry, ClaimStatus, FileClaim } from "./turns.js";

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
  /**
   * Changes a created task's fields without a transition: the budget (`resume --add-budget`) and
   * the state note (a refused `apptoria approve` records why).
   */
  patchTask(
    tenantId: string,
    id: string,
    patch: { budgetUsd?: number; note?: string; displayTitle?: string },
  ): Promise<TaskRecord>;
  close(): Promise<void>;
}

/** Who claims a lease. `pid` is set later by `adopt` when another process does the work. */
export type ClaimOwner = { kind: "runner" | "cli"; runnerId?: string; host: string; pid?: number };
export type Claim = { lease: Lease; record: TaskRecord };

/**
 * Hands tasks to working processes with leases (design 4.1). A task is never leased twice, and
 * the number of live leases is the only definition of "active". Claiming never changes the task
 * state: the handlers do that.
 */
export interface TaskQueue {
  /** Hands the task to the runner (dispatch = runner) and clears notBefore. */
  enqueue(tenantId: string, taskId: string): Promise<void>;
  /** Takes the task back from the runner (dispatch = manual). */
  hold(tenantId: string, taskId: string): Promise<void>;
  /** Keeps the task out of the queue until a time, with the reason shown in status. */
  defer(tenantId: string, taskId: string, notBefore: string, reason: string): Promise<void>;
  /**
   * In one transaction: if fewer than maxActive leases are live, lease the first task with
   * dispatch = runner, a state in runnableStates, no live lease, and notBefore not in the future
   * (urgent first, then oldest). Does not change the task state.
   */
  claimNext(input: {
    tenantId: string;
    owner: ClaimOwner;
    leaseMs: number;
    runnableStates: readonly TaskState[];
    maxActive: number;
  }): Promise<Claim | undefined>;
  /** Leases one named task for a foreground run. Capacity is not checked: the Operator asked. */
  claimTask(input: {
    tenantId: string;
    taskId: string;
    owner: ClaimOwner;
    leaseMs: number;
  }): Promise<Claim | { refused: "leased"; lease: Lease } | { refused: "not_found" }>;
  /** The working process records its pid on the lease. False when the lease is gone. */
  adopt(leaseId: string, pid: number): Promise<boolean>;
  /** Extends the lease. alive is false when it was released or reaped. */
  heartbeat(
    leaseId: string,
    leaseMs: number,
  ): Promise<{ alive: boolean; request?: "yield" | "kill" }>;
  /** Asks the holder to stop at the next step boundary (yield) or at once (kill). */
  request(tenantId: string, taskId: string, request: "yield" | "kill"): Promise<Lease | undefined>;
  /** Ends a lease. crashed and expired add one to abandon_count; settled resets it. Idempotent. */
  release(leaseId: string, outcome: LeaseOutcome, note?: string): Promise<{ abandonCount: number }>;
  /** Ends every live lease the predicate calls dead and returns them with the new abandon count. */
  reap(
    tenantId: string,
    isDead: (lease: Lease) => boolean,
  ): Promise<(Lease & { abandonCount: number })[]>;
  liveLeases(tenantId: string): Promise<Lease[]>;
  /** Number of live leases: the only definition of "active". */
  activeCount(tenantId: string): Promise<number>;
}

/** One started worker (design 4.2). `exit` never rejects. */
export interface RunningTask {
  readonly pid?: number;
  readonly exit: Promise<WorkerExit>;
  /** Kills the worker and everything it started. */
  kill(): Promise<void>;
}

/**
 * Starts the work for a claimed lease: a `apptoria worker` child process in phase 1, the
 * orchestrator in this process for tests and a one-slot container (the `Runner` of architecture
 * 8.1).
 */
export interface TaskRunner {
  start(claim: Claim): RunningTask;
}

/** The runners serving each tenant (design 4.3). Phase 1 allows one live runner per tenant. */
export interface RunnerRegistry {
  /** Registers a runner unless a live one exists for the tenant; returns the live one instead. */
  register(
    input: Omit<RunnerInfo, "heartbeatAt" | "startedAt" | "stoppedAt" | "stopRequest">,
    isDead: (runner: RunnerInfo) => boolean,
  ): Promise<{ registered: true; runner: RunnerInfo } | { registered: false; live: RunnerInfo }>;
  /**
   * Records that the runner is alive and returns its stop request. A runner whose row is gone or
   * was marked stopped gets "now".
   */
  heartbeat(runnerId: string, statusNote?: string): Promise<{ stopRequest?: "drain" | "now" }>;
  /** Asks the running runner to stop; "now" is never weakened to "drain". */
  requestStop(tenantId: string, mode: "drain" | "now"): Promise<RunnerInfo | undefined>;
  markStopped(runnerId: string, reason: string): Promise<void>;
  live(tenantId: string, isDead: (runner: RunnerInfo) => boolean): Promise<RunnerInfo | undefined>;
}

/** The spend ledger (design 4.4). Rows come from the step metas, which stay the truth. */
export interface CostLedger {
  /** Inserts entries, ignoring ones already present. */
  record(entries: SpendEntry[]): Promise<void>;
  /** Spend in USD that matches the filter. */
  total(q: CostFilter): Promise<number>;
  /** Spend grouped by task, project, machine, provider, model, day, or month, largest first. */
  summarize(q: CostQuery): Promise<CostRow[]>;
}

/** Time, injectable so the runner loop and the daily cap can be tested with a fake clock. */
export interface Clock {
  now(): Date;
  sleep(ms: number): Promise<void>;
  /** Local midnight at the start of the day that contains `d`. */
  startOfLocalDay(d: Date): Date;
}

// Milestone 1 ports.

export type ProjectRef = { tenantId: string; projectId: string };

/** A product. `location` is a local path in phase 1 and can be a repo URL later. */
export type Project = ProjectRef & { location: string; createdAt: string };

export interface ProjectRegistry {
  /** Throws if the ID is already registered with another location. */
  upsert(project: Omit<Project, "createdAt">): Promise<Project>;
  get(ref: ProjectRef): Promise<Project | undefined>;
  /** Every product of the tenant, by project id. */
  list(tenantId: string): Promise<Project[]>;
}

export type Workspace = { path: string; branch: string; baseRef: string; baseSha: string };

/** How a reviewed head relates to the default branch (milestone 4 design 4.1). */
export type MergeReadiness = {
  defaultBranch: string;
  defaultSha: string;
  /** The default branch tip is an ancestor of the head: the tree that lands is the tree that was verified. */
  upToDate: boolean;
  /** The default branch already contains the head. */
  alreadyMerged: boolean;
  /** Commits on the default branch that the head lacks. */
  behindBy: number;
};

/**
 * What `ProjectHost.ensureMergeGate` did (milestone 4 design 4.1 and 8.2). `installed`,
 * `updated`, and `current` mean the product enforces the gate; `disabled` means the Operator
 * turned it off (`risk.installHook: false`) or the host was built without hook settings; the
 * others name why the product could not be protected.
 */
export type MergeGateStatus = {
  status:
    | "installed"
    | "updated"
    | "current"
    | "disabled"
    | "foreign_hooks_path"
    | "foreign_hook"
    | "unsupported";
  hooksDir?: string;
  detail?: string;
};

/** Where product code lives. Phase 1: local git repos. Phase 2+: GitHub. */
export interface ProjectHost {
  /** Throws if the location is not a git repo with at least one commit. */
  inspect(project: Project): Promise<{ defaultBranch: string; headSha: string }>;
  /** Creates the task worktree and branch, or returns them if they exist. */
  ensureWorkspace(project: Project, input: { taskId: string; branch: string }): Promise<Workspace>;
  head(ws: Workspace): Promise<{ sha: string; clean: boolean; dirtyFiles: string[] }>;
  /**
   * Removes lock files that a git process of this workspace left behind when it was killed (a
   * crashed or stopped worker, milestone 3), so the next step can commit. Call it only while no
   * other step of the task runs. Returns the files removed.
   */
  releaseStaleLocks?(ws: Workspace): Promise<string[]>;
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
  /**
   * Removes the task worktree. `deleteBranchIfEmpty` deletes the branch when it has no commits
   * past the base; `deleteBranchIfMerged` deletes it when the default branch contains its tip
   * (after `apptoria approve`, like `git branch -d`).
   */
  removeWorkspace(
    project: Project,
    ws: Workspace,
    options: {
      deleteBranchIfEmpty: boolean;
      deleteBranchIfMerged?: boolean;
      /**
       * Deletes the branch even when it is not merged (milestone 5 design 4.1). Only ever passed
       * for a `factory/brain/` branch.
       */
      deleteBranch?: boolean;
    },
  ): Promise<void>;
  /**
   * Writes files into a factory-owned workspace and commits them with the factory identity and
   * hooks off (milestone 5 design 4.1). `resetToBase` first resets the workspace branch to the
   * default branch tip, discarding what a crashed run left. Only paths in `files` are staged.
   * `changed: false` when the tree already matched. On a GitHub host: commits on the pull
   * request branch through the API.
   */
  commitFiles(
    ws: Workspace,
    input: {
      files: { path: string; text: string }[];
      message: string;
      resetToBase?: boolean;
      /** Author and committer of the commit (milestone 8 item 25), passed as git environment. */
      author?: GitIdentity;
    },
  ): Promise<{ sha: string; changed: boolean }>;
  /**
   * Merges the reviewed head of a task branch into the default branch with a merge commit
   * (design 4.4). Refuses when the branch moved past `expectedHeadSha`, when the tree that has
   * the default branch checked out has modified tracked files, or on a conflict (aborted).
   * `already_merged` when the default branch already contains the head (a rerun after a crash).
   * On a GitHub host this maps to a PR merge.
   */
  merge(
    project: Project,
    input: { branch: string; expectedHeadSha: string; message: string; author?: GitIdentity },
  ): Promise<
    | { status: "merged"; mergeSha: string }
    | { status: "already_merged"; mergeSha: string }
    | { status: "refused"; reason: "dirty" | "branch_moved" | "conflict"; detail: string }
  >;
  /**
   * How the reviewed head relates to the default branch (milestone 4 design 4.1). Read-only.
   * Throws when the head is not a commit of the repository. On a GitHub host: the pull request's
   * merge state.
   */
  mergeReadiness(project: Project, input: { headSha: string }): Promise<MergeReadiness>;
  /**
   * Makes the product enforce the risk gate on merges into its default branch (milestone 4
   * design 4.1). Local git: installs the two hooks of design section 8. GitHub host (phase 2):
   * requires the `risk-gate` check in branch protection. Idempotent. Never throws for a product
   * it cannot protect; it reports why.
   */
  ensureMergeGate?(project: Project): Promise<MergeGateStatus>;
  /**
   * Writes every branch and tag of the product to a git bundle file and verifies it (design 9).
   * `refs` is 0, and no file is written, for a repository with no commits. `dirty` reports
   * uncommitted changes, which a bundle does not hold. A local-phase tool: on GitHub the product
   * is already off the machine.
   */
  bundle(
    project: Project,
    file: string,
  ): Promise<{ refs: number; defaultBranch?: string; headSha: string; dirty: boolean }>;
  /**
   * A detached worktree at `sha` in `<worktreesDir>/<tenant>/<project>/<name>`, or the existing
   * one when it is at `sha` (milestone 6 design 6.2). `Workspace.branch` is "". Throws when `sha`
   * is not a commit of the repository.
   */
  ensureSnapshot(
    project: Project,
    input: { name: string; sha: string; baseSha: string },
  ): Promise<Workspace>;
  /** Removes that worktree and prunes. False when the folder could not be deleted (files in use). */
  removeSnapshot(project: Project, name: string): Promise<boolean>;
  /** Tracked files of a workspace, with forward slashes (`git ls-files`). */
  listFiles(ws: Workspace): Promise<string[]>;
  /**
   * Lines of every tracked text file at a commit of the workspace, by path with forward slashes
   * (milestone 8 item 19, the project map). Binary files are left out. Optional: without it the
   * map has no list of large files.
   */
  lineCounts?(ws: Workspace, sha: string): Promise<Record<string, number>>;

  // Milestone 7 (design 8.2).

  /**
   * Files changed between two commits, limited to `paths` (files, or folders as prefixes) when
   * given, taken literally. No worktree needed. `patch` adds the unified patch of those files.
   */
  compare(
    project: Project,
    input: { from: string; to: string; paths?: string[]; patch?: boolean },
  ): Promise<{ files: CompareFile[]; patch?: string }>;
  /**
   * Merges the default branch at `targetSha` into the workspace branch. `commit: false` leaves a
   * clean merge staged and uncommitted. A fast-forward is taken when the branch has no commit of
   * its own. Factory identity, hooks off. Called with a merge in progress it answers from the
   * index. On GitHub: "update branch".
   */
  mergeDefaultInto(ws: Workspace, input: MergeDefaultInput): Promise<MergeDefaultResult>;
  /** Writes these files in a merge in progress and stages them. */
  resolveMergePaths(ws: Workspace, files: { path: string; text: string }[]): Promise<void>;
  /** Commits a merge in progress whose paths are all resolved. Throws when unmerged paths remain. */
  concludeMerge(
    ws: Workspace,
    input: { message: string; author?: GitIdentity },
  ): Promise<{ headSha: string }>;
  /** Whether a merge is in progress, its unmerged paths, and files of `check` with a conflict marker. */
  mergeState(
    ws: Workspace,
    check?: string[],
  ): Promise<{ inProgress: boolean; unmerged: string[]; markers: string[] }>;
  /** `git merge-file -p --union` over three texts; the result keeps the line endings of `theirs`. */
  unionMerge(input: { base: string; ours: string; theirs: string }): Promise<string>;
  /**
   * The best common ancestor of two commits, or undefined when they share none (milestone 7
   * design 6.2: the base `B` of a sync). Read-only.
   */
  mergeBase(project: Project, input: { a: string; b: string }): Promise<string | undefined>;
  /** The first-parent commits of the default branch from `from` to `to`, and whether `to` descends from `from`. */
  defaultBranchMoves(
    project: Project,
    input: { from: string; to: string },
  ): Promise<{
    forward: boolean;
    /**
     * `subject` names the merged task in a factory merge written before milestone 8
     * (`Merge T-0041: ...`). `parents` holds the shas of its parents in order: two for a merge.
     */
    commits: { sha: string; committerEmail: string; subject?: string; parents?: string[] }[];
  }>;

  // Milestone 8 package 4: no factory traces in the product.

  /**
   * The reflog subjects of a branch of the product repo, newest first, down to (not including)
   * the newest entry that set it to `sinceSha`; all of them when none did. Undefined when the
   * branch has no reflog. Read-only (milestone 8 item 25: the builder shares the repo's identity,
   * so its ref moves are told apart by the reflog action it runs with).
   */
  branchLog?(
    project: Project,
    input: { branch: string; sinceSha: string },
  ): Promise<string[] | undefined>;

  /**
   * The product repo's own git identity (`user.name` and `user.email` as git reads them there),
   * or undefined when either is unset. Read-only: never writes git config.
   */
  repoIdentity?(project: Project): Promise<GitIdentity | undefined>;
  /**
   * The commits of the workspace branch after `sinceSha` on its first-parent chain (its own
   * commits, not those a merge brought in), oldest first, with their full messages and parents
   * (milestone 8 item 24). Read-only.
   */
  commitMessages?(ws: Workspace, sinceSha: string): Promise<CommitMessage[]>;
  /**
   * Recreates the commits after `sinceSha` on the workspace's own branch with new messages, in
   * order, with `git commit-tree`, so every tree stays the same (milestone 8 item 24). Refuses,
   * and changes nothing, when HEAD is not the workspace branch at `expectedHeadSha`, the worktree
   * is not clean or has a merge in progress, the range is not linear, or a commit of the range is
   * reachable from any other branch, tag, remote ref, or factory ref (merged or delivered).
   * Commits up to `sinceSha` keep their hashes. `messages` maps a sha to its new message; the
   * others keep theirs.
   */
  rewriteCommitMessages?(
    ws: Workspace,
    input: {
      sinceSha: string;
      expectedHeadSha: string;
      messages: Record<string, string>;
      author?: GitIdentity;
    },
  ): Promise<
    | { status: "rewritten"; headSha: string; rewritten: { from: string; to: string }[] }
    | { status: "refused"; reason: "moved" | "dirty" | "not_linear" | "shared"; detail: string }
  >;
}

/** A name and an email for git, passed as `GIT_AUTHOR_*` and `GIT_COMMITTER_*`. */
export type GitIdentity = { name: string; email: string };

/** One commit of `ProjectHost.commitMessages`, with the shas of its parents in order. */
export type CommitMessage = { sha: string; parents: string[]; message: string };

/** One file of `ProjectHost.compare`. A rename carries its old path. */
export type CompareFile = {
  path: string;
  oldPath?: string;
  status: "added" | "modified" | "deleted" | "renamed";
  additions: number;
  deletions: number;
  binary: boolean;
};

export type MergeDefaultInput = {
  targetSha: string;
  message?: string;
  commit?: boolean;
  /** Author and committer of the merge commit (milestone 8 item 25). */
  author?: GitIdentity;
};

export type MergeDefaultResult =
  | { status: "up_to_date" | "fast_forwarded" | "merged"; headSha: string }
  | { status: "ready" }
  | { status: "conflicts"; files: string[] };

/** The result of pushing one ref (design 10). */
export type PushResult = {
  ref: string;
  result: "pushed" | "up_to_date" | "rejected" | "failed";
  detail?: string;
};

/** The author and committer of a delivery: the product repo's own git identity (the Operator). */
export type DeliveryIdentity = { name: string; email: string };

/**
 * One delivery (decision 0020, amended 2026-12-07): a commit whose tree is the default branch's
 * tree minus the factory-internal paths, parented on the remote branch tip (or a root commit), so
 * no factory history or message leaves the machine.
 */
export type DeliveryPlan = {
  /** The local default branch tip the delivery is built from. */
  sourceSha: string;
  /** The stripped tree. */
  tree: string;
  /** Number of files delivered. */
  files: number;
  /** Internal top-level entries left out, with their file counts. */
  leftOut: { entry: string; files: number }[];
  /** The remote branch tip the delivery parents on; undefined for a root commit. */
  parent?: string;
  /** The delivery commit; undefined when the stripped tree equals the parent's tree. */
  commit?: string;
};

/** One ref update of a push: `source` (a commit sha, or the same ref when omitted) to `ref`. */
export type PushUpdate = { ref: string; source?: string };

/**
 * Delivers a product to a remote that already exists (design 4.4 and section 10, decision 0020).
 * Only `apptoria publish`, the Operator's foreground command, uses it: never the runner, a worker,
 * or a housekeeping job. A local-phase tool.
 */
export interface ProjectPublisher {
  /** `remote` is a remote name or a URL. `url` is undefined for a name with no remote. */
  inspect(
    project: Project,
    remote: string,
  ): Promise<{ url?: string; defaultBranch: string; headSha: string }>;
  /**
   * Builds the delivery commit of the local default branch without touching the working tree or
   * any branch. Writes only git objects.
   */
  prepareDelivery(
    project: Project,
    input: {
      defaultBranch: string;
      parent?: string;
      message: string;
      identity: DeliveryIdentity;
    },
  ): Promise<DeliveryPlan>;
  /** Pushes each update, never forced. */
  push(
    project: Project,
    input: { remote: string; refs: (string | PushUpdate)[]; token?: string; dryRun: boolean },
  ): Promise<PushResult[]>;
}

/** One `apptoria publish` push of one ref, as recorded in `publications` (`sha`: the delivery). */
export type Publication = {
  tenantId: string;
  projectId: string;
  remoteName: string;
  /** Masked: credentials are never stored. */
  remoteUrl: string;
  ref: string;
  sha: string;
  at: string;
  by: string;
  result: PushResult["result"];
};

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
/** A lesson file under `brain/lessons/` (milestone 5 design 3.5 and 4.3). */
export type BrainLesson = {
  layer: BrainLayer;
  path: string;
  title: string;
  /** `active`, `superseded by <file name>`, or `retired`. */
  status: string;
  /** `YYYY-MM-DD`, or "" when the file has none. */
  date: string;
  /** `all`, `supervisor`, `builder`, `reviewers`, `approver`. */
  appliesTo: string[];
  tags: string[];
  /** The failure signature the lesson answers. */
  trigger?: string;
  /** The first paragraph under `## Guidance`. */
  guidance: string;
};
/** One line of the guidance block (milestone 5 design 8.1). */
export type BrainGuidanceLine = { layer: BrainLayer; path: string; text: string };
export type BrainSnapshot = {
  core: BrainDoc[];
  decisions: BrainDecision[];
  /** Every entry that is neither a core file, a decision, nor a lesson. */
  others: { layer: BrainLayer; path: string }[];
  /** Lessons of both layers (milestone 5). */
  lessons: BrainLesson[];
  /** Set by the brain view of the orchestrator: lines chosen for one machine and task. */
  guidance?: BrainGuidanceLine[];
  /** Set by the brain view: how many current decisions and other paths were left out. */
  omitted?: { decisions: number; others: number };
};
export type BrainRoots = {
  factoryBrainDir: string;
  projectRoot: string;
  /**
   * `<home>/learned/brain`: factory-scope entries the factory learned (milestone 5 design 4.3).
   * Read as part of the factory layer; on the same path the tracked file wins.
   */
  factoryLearnedDir?: string;
};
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
      /** Pages that did not load (non-2xx, timeout), with the reason (milestone 8 item 1). */
      missed?: { page: string; viewport: "desktop" | "mobile"; url: string; reason: string }[];
      /** The base URL the pages were opened at (milestone 8 item 7). */
      baseUrl?: string;
      notes?: string[];
    }
  | { status: "skipped"; code: ScreenshotSkipCode; reason: string };

/** Screenshots of the product UI for the ui and ux reviewers. Never throws for environment problems. */
export interface ScreenshotCapturer {
  capture(input: {
    cwd: string;
    start: string;
    baseUrl: string;
    /** Pages to open; without `viewports`, both desktop and mobile. */
    pages: { name: string; path: string; viewports?: ("desktop" | "mobile")[] }[];
    readyTimeoutMs: number;
    signal?: AbortSignal;
  }): Promise<ScreenshotCapture>;
}

export interface Notifier {
  notify(n: { taskId: string; level: "info" | "warn" | "blocked"; message: string }): Promise<void>;
}

/**
 * A desktop notification (milestone 8 item 28): a toast on Windows, nothing elsewhere. Never
 * throws; a failure is logged once by the adapter.
 */
export interface DesktopNotifier {
  show(n: { title: string; body: string }): Promise<void>;
}

// Milestone 5 ports (design 4.2).

/** A failure record as listed from the store, with what learning did with it. */
export type StoredFailureRecord = FailureRecord & { learnedBy?: string; lessonPath?: string };

/**
 * Failure records indexed across tasks (milestone 5 design 4.2). The run folder
 * (`failures.jsonl`) stays the truth; the index can be rebuilt from it.
 */
export interface FailureStore {
  /** Idempotent by id. */
  record(records: FailureRecord[]): Promise<void>;
  /** Records of one product with class guidance that no learning step consumed yet, oldest first. */
  pendingGuidance(ref: ProjectRef, limit: number): Promise<FailureRecord[]>;
  countBySignature(
    tenantId: string,
    signature: string,
    since?: string,
  ): Promise<{ records: number; tasks: number; projects: number }>;
  markLearned(tenantId: string, ids: string[], by: string, lessonPath?: string): Promise<void>;
  /** Newest first. */
  list(
    tenantId: string,
    filter: { class?: FailureClass; projectId?: string; since?: string; limit?: number },
  ): Promise<StoredFailureRecord[]>;
}

/** One proposed brain entry in the index (milestone 5 design 3.1). */
export type BrainEntryRow = {
  tenantId: string;
  taskId: string;
  /** "E1", "E2", ... */
  entryId: string;
  projectId: string;
  layer: BrainLayer;
  kind: EntryKind;
  level: EntryLevel;
  status: EntryStatus;
  title: string;
  path?: string;
  updatedAt: string;
};

/** Index of proposed brain entries; `proposal.json` in the run folder stays the truth. */
export interface BrainEntryIndex {
  /** Inserts or replaces by (tenant, task, entry). */
  upsert(rows: BrainEntryRow[]): Promise<void>;
  /** By project, task, then entry id. */
  list(
    tenantId: string,
    filter: { projectId?: string; statuses?: EntryStatus[]; taskId?: string },
  ): Promise<BrainEntryRow[]>;
}

/** The names of the product locks: brain changes, and the last check and merge (milestone 7 6.11). */
export type ProjectLockName = "brain" | "merge";

/**
 * One holder per product and name at a time. Phase 1: a pid lock file. Phase 2: an advisory lock.
 * Lock order is always `brain` then `merge`.
 */
export interface ProjectLocks {
  /** Undefined when another live holder kept it for `waitMs`. */
  acquire(
    ref: ProjectRef,
    name: ProjectLockName,
    waitMs: number,
  ): Promise<{ release(): Promise<void> } | undefined>;
}

/** Factory-scope entries the factory learned, outside the tracked brain (milestone 5 design 7.6). */
export interface LearnedBrainStore {
  /** The folder read as part of the factory layer (`<home>/learned/brain`). */
  dir(): string;
  /** `path` is `brain/lessons/<name>.md`. */
  put(path: string, text: string): Promise<void>;
  /** Moves the file to `learned/removed/`. */
  remove(path: string): Promise<void>;
}

/** Where requests come from besides the Operator's terminal (milestone 5 design 10). Phase 2: GitHub issues, Sentry. */
export interface IntakeChannel {
  readonly source: TaskSource;
  /** New items since the cursor. A channel fed by webhooks buffers and returns them here. */
  poll(input: {
    tenantId: string;
    cursor?: string;
    limit: number;
  }): Promise<{ items: IntakeItem[]; cursor?: string }>;
  /** Tells the origin what happened (a comment on the issue). Optional. */
  acknowledge?(
    item: Pick<IntakeItem, "source" | "externalId" | "projectId">,
    update: IntakeUpdate,
  ): Promise<void>;
}

/** Where each channel's poll cursor is kept (`factory_meta`, key `intake_cursor:<source>`). */
export interface IntakeCursors {
  cursor(tenantId: string, source: TaskSource): Promise<string | undefined>;
  setCursor(tenantId: string, source: TaskSource, cursor: string): Promise<void>;
}

/** Which task an external request became, so it is created once (milestone 5 design 10). */
export interface IntakeLedger {
  /** The task already created for this item, if any. */
  find(tenantId: string, source: TaskSource, externalId: string): Promise<string | undefined>;
  link(
    tenantId: string,
    source: TaskSource,
    externalId: string,
    taskId: string,
    receivedAt: string,
  ): Promise<void>;
}

// Milestone 6 ports (design 6.2).

/** Live state of previews, shared by the worker, the runner, and the CLI. Phase 1: SQLite. */
export interface PreviewStore {
  /** Allocates the next id of the task ("P1", "P2", ...) in one transaction. */
  create(input: NewPreview): Promise<PreviewRow>;
  get(ref: TaskRef, previewId: string): Promise<PreviewRow | undefined>;
  find(ref: TaskRef, unitId: string, commitSha: string): Promise<PreviewRow | undefined>;
  /** By task, then preview number. */
  list(
    tenantId: string,
    filter?: {
      taskId?: string;
      projectId?: string;
      statuses?: PreviewStatus[];
      desired?: PreviewDesired;
    },
  ): Promise<PreviewRow[]>;
  /** Compare and set on `expect.status`; undefined when another process changed it first. */
  update(
    ref: TaskRef,
    previewId: string,
    expect: { status: PreviewStatus },
    patch: PreviewPatch,
  ): Promise<PreviewRow | undefined>;
  /** Sets what should happen; the supervisor acts on it. Never changes `removed`. */
  setDesired(
    ref: TaskRef,
    previewId: string,
    desired: PreviewDesired,
    reason?: string,
  ): Promise<void>;
  /**
   * The same for every preview of a task that is not removed; `stopped` does not undo a removal
   * that was asked for. Returns the number of rows changed.
   */
  setDesiredForTask(ref: TaskRef, desired: "stopped" | "removed", reason: string): Promise<number>;
  /** The every_n_tasks counter of a product: adds one and returns it. */
  bumpProjectCounter(ref: ProjectRef): Promise<number>;
  /** Sets that counter to 0. */
  resetProjectCounter(ref: ProjectRef): Promise<void>;
}

/** A started preview app. `exited` never rejects. */
export type PreviewHandle = {
  pid: number;
  port: number;
  url: string;
  exited: Promise<{ code: number | null }>;
};

export type PreviewStartInput = {
  workspace: Workspace;
  commands: { install?: string; seed?: string; start: string };
  /** Skip install and seed: they already ran in this workspace. */
  prepared: boolean;
  /** Extra variables for the app, on top of the scrubbed environment (design 10.1). `PORT` and the URL are added by the host. */
  env: Record<string, string>;
  publicEnvPrefixes: string[];
  portRange: [number, number];
  takenPorts: number[];
  preferredPort?: number;
  startPath?: string;
  readyTimeoutMs: number;
  installTimeoutMs: number;
  seedTimeoutMs: number;
  requireLoopback: boolean;
  logFile: string;
};

export type PreviewStartResult =
  | { ok: true; handle: PreviewHandle; prepared: true; loopback: "passed" | "skipped" }
  | { ok: false; reason: PreviewFailureReason; detail: string; prepared: boolean };

/**
 * Where a preview runs. Phase 1: this machine (`LocalPreviewHost`). Phase 2: a hosting provider,
 * where `prepare` uploads the source, `start` deploys and returns a protected URL, `stop` scales
 * it down, and `remove` deletes the deployment. No method throws for a product or environment
 * problem.
 */
export interface PreviewHost {
  /** "local" in phase 1. */
  readonly kind: string;
  prepare(input: {
    project: Project;
    taskId: string;
    previewId: string;
    commitSha: string;
    baseSha: string;
  }): Promise<
    | { ok: true; workspace: Workspace }
    | { ok: false; reason: "commit_missing" | "worktree_failed"; detail: string }
  >;
  start(input: PreviewStartInput): Promise<PreviewStartResult>;
  /** Stops the app and everything it started, and waits until the port is free or 10 seconds passed. */
  stop(handle: PreviewHandle): Promise<void>;
  /** Stops a process left by a dead runner, by pid. */
  stopLeftover(input: { pid: number; startedAt: string }): Promise<void>;
  /** Deletes the prepared source. False when files were still in use; the caller retries later. */
  remove(input: { project: Project; taskId: string; previewId: string }): Promise<boolean>;
}

/** Opens a URL in the Operator's browser. Only `apptoria preview --open` calls it. */
export interface UrlOpener {
  open(url: string): Promise<{ ok: true } | { ok: false; detail: string }>;
}

// Milestone 7 ports (design 8.1).

/** Who holds which files of a product, and the line of tasks that wait. Phase 1: SQLite. */
export interface FileClaimStore {
  /** The turn check in one transaction (design 5.4 step 4). */
  enter(input: {
    ref: TaskRef;
    projectId: string;
    planVersion: number;
    entries: ClaimEntry[];
  }): Promise<{ claim: FileClaim; blockers: ClaimBlocker[] }>;
  get(ref: TaskRef): Promise<FileClaim | undefined>;
  /** Open rows by default, in line order. */
  list(
    tenantId: string,
    filter?: { projectId?: string; statuses?: ClaimStatus[] },
  ): Promise<FileClaim[]>;
  /** The blockers of a task now (status, the CLI). Empty for a holding or released row. */
  blockers(ref: TaskRef): Promise<ClaimBlocker[]>;
  /** Adds entries to a holding row (built files, a new plan); returns the open claims they overlap. */
  addEntries(ref: TaskRef, entries: ClaimEntry[], planVersion?: number): Promise<ClaimBlocker[]>;
  skip(ref: TaskRef, by: string): Promise<FileClaim | undefined>;
  release(ref: TaskRef, reason: "merged" | "cancelled"): Promise<boolean>;
  /** Promotes every waiting row of the product that nothing ahead blocks; returns them. */
  promote(ref: ProjectRef): Promise<FileClaim[]>;
  markStaleNotified(ref: TaskRef): Promise<void>;
}
