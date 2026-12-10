import { existsSync, readdirSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import type {
  CommitMessage,
  CompareFile,
  GitIdentity,
  MergeDefaultInput,
  MergeDefaultResult,
  MergeGateStatus,
  MergeReadiness,
  Project,
  ProjectHost,
  Workspace,
} from "@apptoria/core";
import { installGateHooks } from "./gate-hook.js";
import { ensureNoHooksDir, type GitOptions, type GitResult, git, gitOut } from "./git.js";

/** Per-worktree lock files a killed `git add` or `git commit` leaves behind. */
const STALE_LOCKS = ["index.lock", "HEAD.lock"] as const;

export type LocalGitProjectHostOptions = {
  /** `<APPTORIA_HOME>/worktrees`, outside every product repo. */
  worktreesDir: string;
  /**
   * The empty folder used as `core.hooksPath` for every git command this host runs (design
   * section 12). Default `<APPTORIA_HOME>/tmp/no-hooks`, next to `worktreesDir`.
   */
  noHooksDir?: string;
  /**
   * Where `unionMerge` writes its three temporary files (milestone 7 design 12). Default: the
   * folder that holds `noHooksDir` (`<APPTORIA_HOME>/tmp`).
   */
  tempDir?: string;
  /**
   * The merge hooks of milestone 4 design 4.2 and section 8, filled by `compose()`. Without it,
   * or with `enabled: false` (`risk.installHook: false`), `ensureMergeGate` returns `disabled`.
   */
  gateHook?: {
    nodePath: string;
    cliEntry: string;
    home: string;
    dbPath?: string;
    /** How the Operator starts the factory, written into the hook's messages. */
    prefix?: string;
    enabled: boolean;
  };
};

/** The folder name of the temporary worktree a merge uses when the default branch is free. */
const MERGE_WORKTREE = "_merge";

type MergeResult = Awaited<ReturnType<ProjectHost["merge"]>>;

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/** The environment that makes `author` the author and committer of a git process (item 25). */
function authorEnv(author: GitIdentity | undefined): Record<string, string> | undefined {
  if (author === undefined) return undefined;
  return {
    GIT_AUTHOR_NAME: author.name,
    GIT_AUTHOR_EMAIL: author.email,
    GIT_COMMITTER_NAME: author.name,
    GIT_COMMITTER_EMAIL: author.email,
  };
}

/** `env` only when set, so options keep their shape under `exactOptionalPropertyTypes`. */
function withEnv(env: Record<string, string> | undefined): { env?: Record<string, string> } {
  return env === undefined ? {} : { env };
}

function checkSegment(kind: string, value: string): void {
  if (!SEGMENT.test(value) || value === "." || value === "..") {
    throw new Error(`Invalid ${kind} for a workspace path: ${JSON.stringify(value)}`);
  }
}

function checkRef(ref: string): void {
  if (ref.length === 0 || ref.startsWith("-") || /[\s\0]/.test(ref)) {
    throw new Error(`Invalid git ref: ${JSON.stringify(ref)}`);
  }
}

async function canonical(path: string): Promise<string> {
  let p: string;
  try {
    p = await realpath(path);
  } catch {
    p = resolve(path);
  }
  return process.platform === "win32" ? p.toLowerCase() : p;
}

type DiffStatus = "added" | "modified" | "deleted" | "renamed";

/**
 * Parses `git diff --name-status -z`: `X\0path\0`, or `Rnnn\0old\0new\0` for renames and
 * copies. A copy counts as added and a type change as modified.
 */
export function parseNameStatusZ(text: string): { path: string; status: DiffStatus }[] {
  const parts = text.split("\0");
  const out: { path: string; status: DiffStatus }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i] as string;
    if (code.length === 0) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const target = parts[i + 2];
      i += 2;
      if (target) out.push({ path: target, status: letter === "R" ? "renamed" : "added" });
      continue;
    }
    const path = parts[i + 1];
    i += 1;
    if (!path) continue;
    const status: DiffStatus = letter === "A" ? "added" : letter === "D" ? "deleted" : "modified";
    out.push({ path, status });
  }
  return out;
}

/** `parseNameStatusZ` that keeps the old path of a rename (milestone 7 `compare`). */
export function parseNameStatusWithOldZ(
  text: string,
): { path: string; oldPath?: string; status: DiffStatus }[] {
  const parts = text.split("\0");
  const out: { path: string; oldPath?: string; status: DiffStatus }[] = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i] as string;
    if (code.length === 0) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const source = parts[i + 1];
      const target = parts[i + 2];
      i += 2;
      if (!target) continue;
      if (letter === "R") out.push({ path: target, oldPath: source ?? "", status: "renamed" });
      else out.push({ path: target, status: "added" });
      continue;
    }
    const path = parts[i + 1];
    i += 1;
    if (!path) continue;
    const status: DiffStatus = letter === "A" ? "added" : letter === "D" ? "deleted" : "modified";
    out.push({ path, status });
  }
  return out;
}

/** A repository-relative path for a write, or a thrown error (no absolute path, `..`, or `.git`). */
function safeRelative(path: string): string {
  const rel = path.replaceAll("\\", "/");
  const parts = rel.split("/");
  if (
    rel.length === 0 ||
    rel.startsWith("/") ||
    /^[A-Za-z]:/.test(rel) ||
    parts.some((p) => p === "" || p === "." || p === "..") ||
    parts[0]?.toLowerCase() === ".git"
  ) {
    throw new Error(`Path must be relative to the repository root: ${JSON.stringify(path)}`);
  }
  return rel;
}

/** A conflict marker at the start of a line (milestone 7 design 6.4). */
const CONFLICT_MARKER = /^(<<<<<<< |>>>>>>> )/m;

/**
 * Parses `git diff --numstat -z`: `add\tdel\tpath\0`, or `add\tdel\t\0old\0new\0` for a
 * rename. Binary files report `-` for both counts. Keyed by the new path.
 */
export function parseNumstatZ(
  text: string,
): Map<string, { additions: number; deletions: number; binary: boolean }> {
  const parts = text.split("\0");
  const out = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    if (entry.length === 0) continue;
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(entry);
    if (!match) continue;
    let path = match[3] as string;
    if (path.length === 0) {
      path = parts[i + 2] ?? "";
      i += 2;
    }
    if (path.length === 0) continue;
    const binary = match[1] === "-" && match[2] === "-";
    out.set(path, {
      additions: binary ? 0 : Number(match[1]),
      deletions: binary ? 0 : Number(match[2]),
      binary,
    });
  }
  return out;
}

type WorktreeEntry = { path: string; branch?: string; bare: boolean };

function parseWorktreeList(text: string): WorktreeEntry[] {
  const entries: WorktreeEntry[] = [];
  let current: WorktreeEntry | undefined;
  for (const line of text.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), bare: false };
      entries.push(current);
    } else if (current && line.startsWith("branch ")) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    } else if (current && line === "bare") {
      current.bare = true;
    }
  }
  return entries;
}

/** Splits NUL-separated `git status --porcelain=v1 -z` output into file paths. */
function parseStatusZ(text: string): string[] {
  const parts = text.split("\0");
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i] as string;
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    files.push(entry.slice(3));
    // Renames and copies carry the original path as the next field.
    if (xy.includes("R") || xy.includes("C")) i++;
  }
  return files;
}

function splitLines(text: string): string[] {
  return text
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function splitZ(text: string): string[] {
  return text.split("\0").filter((s) => s.length > 0);
}

/**
 * The default branch of the repository at `cwd`: `main` when it exists, else the branch of the
 * main worktree. The one rule the host and `apptoria gate` share.
 */
export async function defaultBranchOf(cwd: string, noHooksDir?: string): Promise<string> {
  const opts = noHooksDir !== undefined ? { noHooksDir } : {};
  const main = await git(["show-ref", "--verify", "--quiet", "refs/heads/main"], {
    cwd,
    allowFailure: true,
    ...opts,
  });
  if (main.exitCode === 0) return "main";
  const list = parseWorktreeList(
    await gitOut(["worktree", "list", "--porcelain"], { cwd, ...opts }),
  );
  const branch = list[0]?.branch;
  if (!branch) throw new Error(`Cannot determine the default branch of ${cwd}`);
  return branch;
}

/** A commit object as `git cat-file commit` prints it: tree, people with dates, and message. */
type RawCommit = {
  tree: string;
  author: { name: string; email: string; date: string };
  committer: { name: string; email: string; date: string };
  message: string;
};

function parsePerson(line: string): { name: string; email: string; date: string } {
  const match = /^(.*?) <([^>]*)> (\d+) ([+-]\d{4})$/.exec(line);
  if (!match) throw new Error(`Unreadable commit person line: ${JSON.stringify(line)}`);
  return { name: match[1] as string, email: match[2] as string, date: `@${match[3]} ${match[4]}` };
}

/** Parses a raw commit object. Throws when a header the rewrite needs is missing. */
export function parseRawCommit(raw: string): RawCommit {
  const end = raw.indexOf("\n\n");
  const header = end === -1 ? raw : raw.slice(0, end);
  const message = end === -1 ? "" : raw.slice(end + 2);
  let tree: string | undefined;
  let author: RawCommit["author"] | undefined;
  let committer: RawCommit["committer"] | undefined;
  for (const line of header.split("\n")) {
    if (line.startsWith("tree ")) tree = line.slice(5).trim();
    else if (line.startsWith("author ")) author = parsePerson(line.slice(7));
    else if (line.startsWith("committer ")) committer = parsePerson(line.slice(10));
  }
  if (!tree || !author || !committer) throw new Error("Unreadable commit object");
  return { tree, author, committer, message };
}

/**
 * `ProjectHost` on local git repositories (phase 1). Task worktrees live in
 * `<worktreesDir>/<tenantId>/<projectId>/<taskId>`. Every call is `execFile("git", ...)`; the
 * default branch is never checked out, committed to, or moved.
 */
export class LocalGitProjectHost implements ProjectHost {
  private readonly worktreesDir: string;
  readonly noHooksDir: string;
  private readonly gateHook: LocalGitProjectHostOptions["gateHook"];
  private readonly tempDir: string;

  constructor(options: LocalGitProjectHostOptions) {
    this.worktreesDir = resolve(options.worktreesDir);
    this.gateHook = options.gateHook;
    this.noHooksDir = resolve(
      options.noHooksDir ?? join(dirname(this.worktreesDir), "tmp", "no-hooks"),
    );
    this.tempDir = resolve(options.tempDir ?? dirname(this.noHooksDir));
  }

  /**
   * The no-hooks folder, created if missing and emptied if anything was put in it, so a hook
   * placed there (the folder sits under the agents' temp folder) never runs either.
   */
  private hooksOff(): string {
    return ensureNoHooksDir(this.noHooksDir);
  }

  /** Every git command of this host runs with the product's hooks off (design section 12). */
  private git(args: readonly string[], options: GitOptions): Promise<GitResult> {
    return git(args, { ...options, noHooksDir: this.hooksOff() });
  }

  private gitOut(args: readonly string[], options: GitOptions): Promise<string> {
    return gitOut(args, { ...options, noHooksDir: this.hooksOff() });
  }

  workspacePath(project: Project, taskId: string): string {
    checkSegment("tenant id", project.tenantId);
    checkSegment("project id", project.projectId);
    checkSegment("task id", taskId);
    return join(this.worktreesDir, project.tenantId, project.projectId, taskId);
  }

  private async defaultBranch(cwd: string): Promise<string> {
    return defaultBranchOf(cwd, this.hooksOff());
  }

  async inspect(project: Project): Promise<{ defaultBranch: string; headSha: string }> {
    const cwd = project.location;
    const fail = (detail: string) =>
      new Error(`${cwd} is not a git repository with at least one commit (${detail})`);
    if (!existsSync(cwd)) throw fail("folder not found");
    const inside = await this.git(["rev-parse", "--is-inside-work-tree"], {
      cwd,
      allowFailure: true,
    });
    if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") throw fail("not a work tree");
    // A folder inside another repo (for example under the factory's own clone, where the data
    // folder lives) would otherwise resolve to that outer repo. Only a repo's root counts.
    const top = await this.gitOut(["rev-parse", "--show-toplevel"], { cwd });
    if (!samePath(top.trim(), cwd)) throw fail(`it is inside the repository at ${top.trim()}`);
    const head = await this.git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      cwd,
      allowFailure: true,
    });
    if (head.exitCode !== 0) throw fail("no commits");
    const defaultBranch = await this.defaultBranch(cwd);
    const headSha = await this.gitOut(
      ["rev-parse", "--verify", `refs/heads/${defaultBranch}^{commit}`],
      {
        cwd,
      },
    );
    return { defaultBranch, headSha };
  }

  private async findWorktree(cwd: string, path: string): Promise<WorktreeEntry | undefined> {
    const list = parseWorktreeList(await this.gitOut(["worktree", "list", "--porcelain"], { cwd }));
    const target = await canonical(path);
    for (const entry of list) {
      if ((await canonical(entry.path)) === target) return entry;
    }
    return undefined;
  }

  async ensureWorkspace(
    project: Project,
    input: { taskId: string; branch: string },
  ): Promise<Workspace> {
    const cwd = project.location;
    const { defaultBranch } = await this.inspect(project);
    const branch = input.branch;
    checkRef(branch);
    await this.gitOut(["check-ref-format", "--branch", branch], { cwd });
    if (branch === defaultBranch) {
      throw new Error(`The task branch cannot be the default branch (${defaultBranch})`);
    }
    const path = this.workspacePath(project, input.taskId);
    const branchExists = (await this.branchSha(project, branch)) !== undefined;

    if (existsSync(path)) {
      const entry = await this.findWorktree(cwd, path);
      if (!entry) {
        throw new Error(`${path} exists but is not a worktree of ${cwd}`);
      }
      if (entry.branch !== branch) {
        throw new Error(
          `${path} is a worktree on ${entry.branch ?? "a detached HEAD"}, not ${branch}`,
        );
      }
    } else {
      await this.git(["worktree", "prune"], { cwd });
      await mkdir(dirname(path), { recursive: true });
      if (branchExists) {
        const list = parseWorktreeList(
          await this.gitOut(["worktree", "list", "--porcelain"], { cwd }),
        );
        const holder = list.find((e) => e.branch === branch);
        if (holder) {
          throw new Error(
            `The task branch ${branch} is already checked out in another worktree at ${holder.path}, ` +
              "probably by another factory data folder that reused this task id. " +
              `Remove it (git -C "${cwd}" worktree remove "${holder.path}") and delete the branch, ` +
              "or use a product without factory branches.",
          );
        }
        await this.git(["worktree", "add", path, branch], { cwd });
      } else {
        await this.git(["worktree", "add", "-b", branch, path, defaultBranch], { cwd });
      }
    }
    const baseSha = await this.gitOut(
      ["merge-base", `refs/heads/${defaultBranch}`, `refs/heads/${branch}`],
      {
        cwd,
      },
    );
    return { path, branch, baseRef: defaultBranch, baseSha };
  }

  async head(ws: Workspace): Promise<{ sha: string; clean: boolean; dirtyFiles: string[] }> {
    const sha = await this.gitOut(["rev-parse", "HEAD"], { cwd: ws.path });
    const status = await this.git(
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { cwd: ws.path },
    );
    const dirtyFiles = parseStatusZ(status.stdout);
    return { sha, clean: dirtyFiles.length === 0, dirtyFiles };
  }

  async releaseStaleLocks(ws: Workspace): Promise<string[]> {
    const gitDir = resolve(
      ws.path,
      await this.gitOut(["rev-parse", "--git-dir"], { cwd: ws.path }),
    );
    const removed: string[] = [];
    for (const name of STALE_LOCKS) {
      const file = join(gitDir, name);
      if (!existsSync(file)) continue;
      await rm(file, { force: true });
      removed.push(name);
    }
    return removed;
  }

  async commitsSince(ws: Workspace, sinceSha: string): Promise<{ sha: string; subject: string }[]> {
    checkRef(sinceSha);
    const out = await this.git(["log", "--reverse", "--format=%H%x1f%s%x1e", `${sinceSha}..HEAD`], {
      cwd: ws.path,
    });
    return out.stdout
      .split("\x1e")
      .map((r) => r.trim())
      .filter((r) => r.length > 0)
      .map((r) => {
        const [sha, subject] = r.split("\x1f");
        return { sha: sha as string, subject: subject ?? "" };
      });
  }

  async changedFiles(ws: Workspace, fromSha: string): Promise<string[]> {
    checkRef(fromSha);
    const out = await this.git(
      ["-c", "core.quotePath=false", "diff", "--name-only", "-z", fromSha, "HEAD", "--"],
      { cwd: ws.path },
    );
    return splitZ(out.stdout).sort();
  }

  /**
   * The patch from `fromSha` to HEAD with rename detection, and one entry per changed file from
   * `--name-status -z` joined with `--numstat -z` (design 6.3).
   */
  async diff(ws: Workspace, fromSha: string): ReturnType<ProjectHost["diff"]> {
    checkRef(fromSha);
    const base = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-M"];
    const range = [fromSha, "HEAD", "--"];
    const [patch, numstat, nameStatus] = await Promise.all([
      this.git([...base, ...range], { cwd: ws.path }),
      this.git([...base, "--numstat", "-z", ...range], { cwd: ws.path }),
      this.git([...base, "--name-status", "-z", ...range], { cwd: ws.path }),
    ]);
    const counts = parseNumstatZ(numstat.stdout);
    const files = parseNameStatusZ(nameStatus.stdout).map((f) => {
      const c = counts.get(f.path);
      return {
        path: f.path,
        status: f.status,
        additions: c?.additions ?? 0,
        deletions: c?.deletions ?? 0,
        binary: c?.binary ?? false,
      };
    });
    return { patch: patch.stdout, files };
  }

  async readFileAt(project: Project, ref: string, path: string): Promise<string | undefined> {
    checkRef(ref);
    const rel = path.replaceAll("\\", "/").replace(/^\.\//, "");
    if (rel.startsWith("/") || rel.split("/").includes("..")) {
      throw new Error(`Path must be relative to the repository root: ${JSON.stringify(path)}`);
    }
    const spec = `${ref}:${rel}`;
    const type = await this.git(["cat-file", "-t", spec], {
      cwd: project.location,
      allowFailure: true,
    });
    if (type.exitCode !== 0 || type.stdout.trim() !== "blob") return undefined;
    return (await this.git(["cat-file", "blob", spec], { cwd: project.location })).stdout;
  }

  async branchSha(project: Project, branch: string): Promise<string | undefined> {
    checkRef(branch);
    const out = await this.git(
      ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`],
      {
        cwd: project.location,
        allowFailure: true,
      },
    );
    const sha = out.stdout.trim();
    return out.exitCode === 0 && sha ? sha : undefined;
  }

  async removeWorkspace(
    project: Project,
    ws: Workspace,
    options: {
      deleteBranchIfEmpty: boolean;
      deleteBranchIfMerged?: boolean;
      deleteBranch?: boolean;
    },
  ): Promise<void> {
    const cwd = project.location;
    const entry = existsSync(ws.path) ? await this.findWorktree(cwd, ws.path) : undefined;
    if (entry) {
      await this.git(["worktree", "remove", "--force", entry.path], { cwd });
    }
    await this.git(["worktree", "prune"], { cwd });
    if (!options.deleteBranchIfEmpty && !options.deleteBranchIfMerged && !options.deleteBranch) {
      return;
    }
    const defaultBranch = await this.defaultBranch(cwd);
    if (ws.branch === defaultBranch) return;
    const tip = await this.branchSha(project, ws.branch);
    if (!tip) return;
    if (options.deleteBranch) {
      // Milestone 5 design 4.1: only ever passed for a `factory/brain/` branch.
      await this.git(["branch", "-D", ws.branch], { cwd });
      return;
    }
    if (options.deleteBranchIfMerged) {
      // `git branch -d` checks against the main tree's HEAD, which may not be the default
      // branch; the same rule is checked against the default branch itself.
      const merged = await this.git(
        ["merge-base", "--is-ancestor", tip, `refs/heads/${defaultBranch}`],
        { cwd, allowFailure: true },
      );
      if (merged.exitCode === 0) {
        await this.git(["branch", "-D", ws.branch], { cwd });
        return;
      }
    }
    if (!options.deleteBranchIfEmpty) return;
    checkRef(ws.baseSha);
    const count = await this.gitOut(
      ["rev-list", "--count", `${ws.baseSha}..refs/heads/${ws.branch}`],
      {
        cwd,
      },
    );
    if (count === "0") {
      await this.git(["branch", "-D", ws.branch], { cwd });
    }
  }

  /**
   * Writes files into a factory-owned workspace and commits only those paths with the factory
   * identity and the product's hooks off (milestone 5 design 4.1). `resetToBase` first resets the
   * workspace branch to the default branch tip and removes untracked files, discarding what a
   * crashed run left. `changed: false`, and no commit, when the tree already matched.
   */
  async commitFiles(
    ws: Workspace,
    input: {
      files: { path: string; text: string }[];
      message: string;
      resetToBase?: boolean;
      author?: GitIdentity;
    },
  ): Promise<{ sha: string; changed: boolean }> {
    const cwd = ws.path;
    const paths = input.files.map((f) => {
      const rel = f.path.replaceAll("\\", "/");
      const parts = rel.split("/");
      if (
        rel.length === 0 ||
        rel.startsWith("/") ||
        /^[A-Za-z]:/.test(rel) ||
        parts.some((p) => p === "" || p === "." || p === "..") ||
        parts[0]?.toLowerCase() === ".git"
      ) {
        throw new Error(`Path must be relative to the repository root: ${JSON.stringify(f.path)}`);
      }
      return rel;
    });
    if (input.resetToBase) {
      checkRef(ws.baseRef);
      await this.git(["reset", "--quiet", "--hard", `refs/heads/${ws.baseRef}`], { cwd });
      await this.git(["clean", "--quiet", "-fd"], { cwd });
    }
    for (const [i, f] of input.files.entries()) {
      const target = join(cwd, ...(paths[i] as string).split("/"));
      await mkdir(dirname(target), { recursive: true });
      const current = existsSync(target) ? await readFile(target, "utf8") : undefined;
      if (current !== f.text) await writeFile(target, f.text, "utf8");
    }
    if (paths.length > 0) await this.git(["add", "--", ...paths], { cwd });
    const staged = await this.git(["diff", "--cached", "--quiet", "--", ...paths], {
      cwd,
      allowFailure: true,
    });
    if (paths.length === 0 || staged.exitCode === 0) {
      return { sha: await this.gitOut(["rev-parse", "HEAD"], { cwd }), changed: false };
    }
    await this.git(["commit", "--quiet", "--no-verify", "-m", input.message, "--", ...paths], {
      cwd,
      ...withEnv(authorEnv(input.author)),
    });
    return { sha: await this.gitOut(["rev-parse", "HEAD"], { cwd }), changed: true };
  }

  /** `git merge-base --is-ancestor`: exit 0 is yes, 1 is no, anything else is an error. */
  private async isAncestor(cwd: string, ancestor: string, descendant: string): Promise<boolean> {
    const result = await this.git(["merge-base", "--is-ancestor", ancestor, descendant], {
      cwd,
      allowFailure: true,
    });
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
    throw new Error(
      `git merge-base --is-ancestor ${ancestor} ${descendant} failed in ${cwd}: ${result.stderr.trim()}`,
    );
  }

  /**
   * How the reviewed head relates to the default branch (milestone 4 design 4.1): up to date
   * when the default branch tip is an ancestor of the head, already merged when the default
   * branch contains the head, and the number of default branch commits the head lacks. Read-only.
   */
  async mergeReadiness(project: Project, input: { headSha: string }): Promise<MergeReadiness> {
    const cwd = project.location;
    checkRef(input.headSha);
    const head = input.headSha;
    const known = await this.git(["cat-file", "-e", `${head}^{commit}`], {
      cwd,
      allowFailure: true,
    });
    if (known.exitCode !== 0) throw new Error(`${head} is not a commit in ${cwd}`);
    const defaultBranch = await this.defaultBranch(cwd);
    const ref = `refs/heads/${defaultBranch}`;
    const defaultSha = await this.gitOut(["rev-parse", "--verify", `${ref}^{commit}`], { cwd });
    const upToDate = await this.isAncestor(cwd, ref, head);
    const alreadyMerged = await this.isAncestor(cwd, head, ref);
    const behindBy = Number(await this.gitOut(["rev-list", "--count", `${head}..${ref}`], { cwd }));
    return { defaultBranch, defaultSha, upToDate, alreadyMerged, behindBy };
  }

  /**
   * Installs or updates the two merge hooks in the product's hooks folder (milestone 4 design
   * 8.2). Idempotent; never throws: a product it cannot protect is reported with its reason.
   */
  async ensureMergeGate(project: Project): Promise<MergeGateStatus> {
    const hook = this.gateHook;
    if (!hook?.enabled) return { status: "disabled" };
    try {
      return await installGateHooks(project.location, {
        nodePath: hook.nodePath,
        cliEntry: hook.cliEntry,
        home: hook.home,
        ...(hook.dbPath !== undefined ? { dbPath: hook.dbPath } : {}),
        ...(hook.prefix !== undefined ? { prefix: hook.prefix } : {}),
        tenantId: project.tenantId,
        projectId: project.projectId,
      });
    } catch (error) {
      return {
        status: "unsupported",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /**
   * Merges the reviewed head into the default branch with a merge commit (design 4.4 and
   * section 7, step 3), with the product's hooks off. Where the default branch is checked out,
   * the merge runs in that tree, which must have no modified tracked files; where it is not, a
   * temporary worktree `_merge` next to the task worktrees is used and removed. A conflict is
   * aborted and leaves every tree as it was. A rerun after the merge returns `already_merged`.
   */
  async merge(
    project: Project,
    input: { branch: string; expectedHeadSha: string; message: string; author?: GitIdentity },
  ): Promise<MergeResult> {
    const cwd = project.location;
    checkRef(input.branch);
    checkRef(input.expectedHeadSha);
    const head = input.expectedHeadSha;
    const defaultBranch = await this.defaultBranch(cwd);
    if (input.branch === defaultBranch) {
      throw new Error(`The task branch cannot be the default branch (${defaultBranch})`);
    }
    const tip = await this.branchSha(project, input.branch);
    if (tip !== undefined && tip !== head) {
      return {
        status: "refused",
        reason: "branch_moved",
        detail: `${input.branch} is at ${tip}, not the reviewed ${head}`,
      };
    }
    const known = await this.git(["cat-file", "-e", `${head}^{commit}`], {
      cwd,
      allowFailure: true,
    });
    if (known.exitCode !== 0) {
      return {
        status: "refused",
        reason: "branch_moved",
        detail: `${input.branch} is gone and ${head} is not in the repository`,
      };
    }
    const contained = await this.git(
      ["merge-base", "--is-ancestor", head, `refs/heads/${defaultBranch}`],
      { cwd, allowFailure: true },
    );
    if (contained.exitCode === 0) {
      return {
        status: "already_merged",
        mergeSha: await this.mergeCommitOf(cwd, head, defaultBranch),
      };
    }
    if (tip === undefined) {
      return {
        status: "refused",
        reason: "branch_moved",
        detail: `${input.branch} no longer exists and ${defaultBranch} does not contain ${head}`,
      };
    }

    const list = parseWorktreeList(await this.gitOut(["worktree", "list", "--porcelain"], { cwd }));
    const checkedOut = list.find((entry) => !entry.bare && entry.branch === defaultBranch);
    if (checkedOut) {
      const status = await this.git(
        ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=no"],
        { cwd: checkedOut.path },
      );
      const modified = parseStatusZ(status.stdout);
      if (modified.length > 0) {
        return {
          status: "refused",
          reason: "dirty",
          detail: `${checkedOut.path} has modified tracked files: ${modified.join(", ")}`,
        };
      }
      return this.mergeIn(checkedOut.path, head, input.message, input.author);
    }

    const path = this.workspacePath(project, MERGE_WORKTREE);
    await this.dropMergeWorktree(cwd, path);
    await mkdir(dirname(path), { recursive: true });
    await this.git(["worktree", "add", path, defaultBranch], { cwd });
    try {
      return await this.mergeIn(path, head, input.message, input.author);
    } finally {
      await this.dropMergeWorktree(cwd, path);
    }
  }

  /**
   * `git bundle create <file> --all` in the product repo, then `git bundle verify` (design 9,
   * step 3), with the product's hooks off. Every branch and tag is included, the task branches
   * too. A repository with no commits gives `refs: 0` and no file.
   */
  async bundle(project: Project, file: string): ReturnType<ProjectHost["bundle"]> {
    const cwd = project.location;
    const refs = splitLines(
      await this.gitOut(["for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags"], {
        cwd,
      }),
    );
    const status = await this.git(
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=normal"],
      { cwd, allowFailure: true },
    );
    const dirty = status.exitCode === 0 && status.stdout.length > 0;
    if (refs.length === 0) return { refs: 0, headSha: "", dirty };
    const defaultBranch = await this.defaultBranch(cwd);
    const headSha = await this.gitOut(["rev-parse", "--verify", `refs/heads/${defaultBranch}`], {
      cwd,
    });
    const target = resolve(file);
    await mkdir(dirname(target), { recursive: true });
    await this.git(["bundle", "create", target, "--all"], { cwd });
    await this.git(["bundle", "verify", target], { cwd });
    return { refs: refs.length, defaultBranch, headSha, dirty };
  }

  /**
   * Recreates a product repository from a bundle in `dir`, which must be missing or empty
   * (design 9, restore step 1): `git init`, fetch every ref of the bundle, and check out the
   * default branch. Hooks are off; the new repository has none anyway.
   */
  async restoreBundle(file: string, dir: string, defaultBranch: string): Promise<void> {
    checkRef(defaultBranch);
    if (existsSync(dir) && readdirSync(dir).length > 0) {
      throw new Error(`${dir} is not empty`);
    }
    await mkdir(dir, { recursive: true });
    await this.git(["init", "--quiet", "-b", defaultBranch], { cwd: dir });
    await this.git(["fetch", "--quiet", "--update-head-ok", resolve(file), "+refs/*:refs/*"], {
      cwd: dir,
    });
    await this.git(["reset", "--quiet", "--hard", `refs/heads/${defaultBranch}`], { cwd: dir });
  }

  /** `git merge --no-ff` in one tree; a conflict or a refusal leaves the tree as it was. */
  private async mergeIn(
    cwd: string,
    head: string,
    message: string,
    author?: GitIdentity,
  ): Promise<MergeResult> {
    const merged = await this.git(["merge", "--no-ff", "--no-edit", "-m", message, head], {
      cwd,
      allowFailure: true,
      ...withEnv(authorEnv(author)),
    });
    if (merged.exitCode === 0) {
      return { status: "merged", mergeSha: await this.gitOut(["rev-parse", "HEAD"], { cwd }) };
    }
    const unmerged = await this.git(
      ["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=U", "-z"],
      { cwd, allowFailure: true },
    );
    const conflicts = splitZ(unmerged.stdout).sort();
    const inProgress = await this.git(["rev-parse", "--verify", "--quiet", "MERGE_HEAD"], {
      cwd,
      allowFailure: true,
    });
    if (inProgress.exitCode === 0) await this.git(["merge", "--abort"], { cwd });
    if (conflicts.length > 0) {
      return {
        status: "refused",
        reason: "conflict",
        detail: `merge conflict in ${conflicts.join(", ")}`,
      };
    }
    const why = `${merged.stderr}\n${merged.stdout}`.trim();
    if (/would be overwritten|local changes/i.test(why)) {
      return { status: "refused", reason: "dirty", detail: why };
    }
    return { status: "refused", reason: "conflict", detail: why || "git merge failed" };
  }

  /** The merge commit that brought `head` into the default branch, else the branch tip. */
  private async mergeCommitOf(cwd: string, head: string, defaultBranch: string): Promise<string> {
    const out = await this.gitOut(
      [
        "rev-list",
        "--reverse",
        "--ancestry-path",
        "--merges",
        "--parents",
        `${head}..refs/heads/${defaultBranch}`,
      ],
      { cwd },
    );
    for (const line of out.split("\n")) {
      const [sha, ...parents] = line.trim().split(" ");
      if (sha && parents.includes(head)) return sha;
    }
    return this.gitOut(["rev-parse", `refs/heads/${defaultBranch}`], { cwd });
  }

  /**
   * A detached worktree at `sha` in `<worktreesDir>/<tenant>/<project>/<name>`, or the existing
   * one when it is at `sha` (milestone 6 design 6.2). It holds no branch, so the task branch can
   * still be deleted after a merge. Throws when `sha` is not a commit of the repository.
   */
  async ensureSnapshot(
    project: Project,
    input: { name: string; sha: string; baseSha: string },
  ): Promise<Workspace> {
    const cwd = project.location;
    checkRef(input.sha);
    const resolved = await this.git(["rev-parse", "--verify", "--quiet", `${input.sha}^{commit}`], {
      cwd,
      allowFailure: true,
    });
    const sha = resolved.stdout.trim();
    if (resolved.exitCode !== 0 || sha === "") {
      throw new Error(`${input.sha} is not a commit of ${cwd}`);
    }
    const path = this.workspacePath(project, input.name);
    const baseRef = await this.defaultBranch(cwd);
    if (existsSync(path)) {
      const entry = await this.findWorktree(cwd, path);
      if (entry && entry.branch === undefined) {
        const at = await this.git(["rev-parse", "HEAD"], { cwd: path, allowFailure: true });
        if (at.exitCode === 0 && at.stdout.trim() === sha) {
          return { path, branch: "", baseRef, baseSha: input.baseSha };
        }
      }
      if (entry && entry.branch !== undefined) {
        throw new Error(`${path} is a worktree on ${entry.branch}, not a snapshot`);
      }
      // Another commit, or a folder left without its worktree entry: build it again.
      if (entry) await this.git(["worktree", "remove", "--force", entry.path], { cwd });
      if (existsSync(path)) await rm(path, { recursive: true, force: true });
    }
    await this.git(["worktree", "prune"], { cwd });
    await mkdir(dirname(path), { recursive: true });
    await this.git(["worktree", "add", "--detach", path, sha], { cwd });
    return { path, branch: "", baseRef, baseSha: input.baseSha };
  }

  /**
   * Removes a snapshot worktree and prunes. On Windows a folder with files still open cannot be
   * deleted: three tries, one second apart, then false.
   */
  async removeSnapshot(project: Project, name: string): Promise<boolean> {
    const cwd = project.location;
    const path = this.workspacePath(project, name);
    for (let attempt = 1; attempt <= 3; attempt++) {
      if (existsSync(path)) {
        const entry = await this.findWorktree(cwd, path);
        if (entry) {
          await this.git(["worktree", "remove", "--force", entry.path], {
            cwd,
            allowFailure: true,
          });
        }
        try {
          await rm(path, { recursive: true, force: true });
        } catch {
          // Files still in use; tried again below.
        }
      }
      if (!existsSync(path)) {
        await this.git(["worktree", "prune"], { cwd, allowFailure: true });
        return true;
      }
      if (attempt < 3) await new Promise((r) => setTimeout(r, 1000));
    }
    return false;
  }

  /** Tracked files of a workspace, with forward slashes. */
  async listFiles(ws: Workspace): Promise<string[]> {
    const out = await this.git(["-c", "core.quotePath=false", "ls-files", "-z"], { cwd: ws.path });
    return splitZ(out.stdout).map((f) => f.replaceAll("\\", "/"));
  }

  /** `git grep -c -I -e ""` at the commit: one line per text file, `<sha>:<path>\0<count>`. */
  async lineCounts(ws: Workspace, sha: string): Promise<Record<string, number>> {
    checkRef(sha);
    const out = await this.git(
      ["-c", "core.quotePath=false", "grep", "-z", "-c", "-I", "-e", "", sha, "--"],
      { cwd: ws.path, allowFailure: true },
    );
    const counts: Record<string, number> = {};
    const prefix = `${sha}:`;
    for (const line of out.stdout.split("\n")) {
      const nul = line.indexOf("\0");
      if (nul < 0) continue;
      const name = line.slice(0, nul);
      const path = name.startsWith(prefix) ? name.slice(prefix.length) : name;
      const n = Number(line.slice(nul + 1));
      if (path !== "" && Number.isFinite(n)) counts[path.replaceAll("\\", "/")] = n;
    }
    return counts;
  }

  // Milestone 7 (design 8.2).

  /**
   * Files changed between two commits with rename detection, limited to `paths` taken literally
   * and without regard to letter case (`:(literal,icase)`), with the patch when asked. Runs in the
   * product repo; no worktree needed.
   */
  async compare(
    project: Project,
    input: { from: string; to: string; paths?: string[]; patch?: boolean },
  ): Promise<{ files: CompareFile[]; patch?: string }> {
    checkRef(input.from);
    checkRef(input.to);
    const cwd = project.location;
    if (input.paths !== undefined && input.paths.length === 0) {
      return input.patch ? { files: [], patch: "" } : { files: [] };
    }
    const specs = (input.paths ?? []).map((p) => `:(literal,icase)${safeRelative(p)}`);
    const base = ["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "-M"];
    const range = [input.from, input.to, "--", ...specs];
    const [numstat, nameStatus, patch] = await Promise.all([
      this.git([...base, "--numstat", "-z", ...range], { cwd }),
      this.git([...base, "--name-status", "-z", ...range], { cwd }),
      input.patch ? this.git([...base, ...range], { cwd }) : Promise.resolve(undefined),
    ]);
    const counts = parseNumstatZ(numstat.stdout);
    const files = parseNameStatusWithOldZ(nameStatus.stdout).map((f) => {
      const c = counts.get(f.path);
      return {
        path: f.path,
        ...(f.oldPath !== undefined ? { oldPath: f.oldPath } : {}),
        status: f.status,
        additions: c?.additions ?? 0,
        deletions: c?.deletions ?? 0,
        binary: c?.binary ?? false,
      };
    });
    return patch ? { files, patch: patch.stdout } : { files };
  }

  /** Unmerged paths of the index of a worktree. */
  private async unmerged(cwd: string): Promise<string[]> {
    const out = await this.git(
      ["-c", "core.quotePath=false", "diff", "--name-only", "--diff-filter=U", "-z"],
      { cwd },
    );
    return [...new Set(splitZ(out.stdout))].sort();
  }

  /**
   * Whether a merge is in progress in a worktree. The file is found with `rev-parse --git-path`,
   * so a linked worktree's own git folder is used (design 12), never a path built by hand.
   */
  private async mergeInProgress(cwd: string): Promise<boolean> {
    const rel = await this.gitOut(["rev-parse", "--git-path", "MERGE_HEAD"], { cwd });
    return existsSync(isAbsolute(rel) ? rel : resolve(cwd, rel));
  }

  /**
   * Merges the default branch at `targetSha` into the workspace branch (milestone 7 design 6.3):
   * a fast-forward when the branch has no commit of its own, else `git merge --no-ff`, staged and
   * not committed with `commit: false`. With a merge already in progress it answers from the index.
   * Factory identity, hooks off.
   */
  async mergeDefaultInto(ws: Workspace, input: MergeDefaultInput): Promise<MergeDefaultResult> {
    checkRef(input.targetSha);
    const cwd = ws.path;
    if (await this.mergeInProgress(cwd)) {
      const files = await this.unmerged(cwd);
      return files.length > 0 ? { status: "conflicts", files } : { status: "ready" };
    }
    const head = await this.gitOut(["rev-parse", "HEAD"], { cwd });
    if (await this.isAncestor(cwd, input.targetSha, head)) {
      return { status: "up_to_date", headSha: head };
    }
    if (await this.isAncestor(cwd, head, input.targetSha)) {
      await this.git(["merge", "--quiet", "--ff-only", input.targetSha], {
        cwd,
        ...withEnv(authorEnv(input.author)),
      });
      return {
        status: "fast_forwarded",
        headSha: await this.gitOut(["rev-parse", "HEAD"], { cwd }),
      };
    }
    // Milestone 8 item 24: the task branch's name holds the task id, so it is not in the message.
    const message = input.message ?? `Merge ${ws.baseRef}`;
    const commit = input.commit ?? true;
    const merged = await this.git(
      [
        "merge",
        "--quiet",
        "--no-ff",
        commit ? "--no-edit" : "--no-commit",
        "-m",
        message,
        input.targetSha,
      ],
      { cwd, allowFailure: true, ...withEnv(authorEnv(input.author)) },
    );
    if (merged.exitCode === 0) {
      if (commit) {
        return { status: "merged", headSha: await this.gitOut(["rev-parse", "HEAD"], { cwd }) };
      }
      return { status: "ready" };
    }
    const files = await this.unmerged(cwd);
    if (files.length > 0 && (await this.mergeInProgress(cwd)))
      return { status: "conflicts", files };
    const why = `${merged.stderr}\n${merged.stdout}`.trim();
    throw new Error(
      `Could not merge ${input.targetSha} into ${ws.branch}: ${why || "git merge failed"}`,
    );
  }

  /** Writes these files in a merge in progress and stages them. */
  async resolveMergePaths(ws: Workspace, files: { path: string; text: string }[]): Promise<void> {
    if (files.length === 0) return;
    const cwd = ws.path;
    const paths = files.map((f) => safeRelative(f.path));
    for (const [i, f] of files.entries()) {
      const target = join(cwd, ...(paths[i] as string).split("/"));
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, f.text, "utf8");
    }
    await this.git(["add", "--", ...paths], { cwd });
  }

  /** Commits a merge in progress whose paths are all resolved, with the factory identity, hooks off. */
  async concludeMerge(
    ws: Workspace,
    input: { message: string; author?: GitIdentity },
  ): Promise<{ headSha: string }> {
    const cwd = ws.path;
    if (!(await this.mergeInProgress(cwd))) {
      throw new Error(`No merge is in progress in ${ws.path}`);
    }
    const unmerged = await this.unmerged(cwd);
    if (unmerged.length > 0) {
      throw new Error(`The merge still has unmerged paths: ${unmerged.join(", ")}`);
    }
    await this.git(["commit", "--quiet", "--no-verify", "-m", input.message], {
      cwd,
      ...withEnv(authorEnv(input.author)),
    });
    return { headSha: await this.gitOut(["rev-parse", "HEAD"], { cwd }) };
  }

  /** Whether a merge is in progress, its unmerged paths, and files of `check` with a conflict marker. */
  async mergeState(
    ws: Workspace,
    check: string[] = [],
  ): Promise<{ inProgress: boolean; unmerged: string[]; markers: string[] }> {
    const cwd = ws.path;
    const inProgress = await this.mergeInProgress(cwd);
    const unmerged = await this.unmerged(cwd);
    const markers: string[] = [];
    for (const path of check) {
      const target = join(cwd, ...safeRelative(path).split("/"));
      if (!existsSync(target)) continue;
      const text = await readFile(target, "utf8").catch(() => "");
      if (CONFLICT_MARKER.test(text)) markers.push(path);
    }
    return { inProgress, unmerged, markers };
  }

  /**
   * `git merge-file -p --union` over three texts in a temporary folder under the factory's temp
   * folder (design 7.4 and 12). The three texts are compared with LF line endings, so a CRLF
   * checkout or a side with other line endings cannot turn the merge into a whole-file change; the
   * result gets the line endings of `theirs`.
   */
  async unionMerge(input: { base: string; ours: string; theirs: string }): Promise<string> {
    await mkdir(this.tempDir, { recursive: true });
    const dir = await mkdtemp(join(this.tempDir, "u-"));
    try {
      const lf = (t: string) => t.replace(/\r\n/g, "\n");
      await writeFile(join(dir, "o"), lf(input.ours), "utf8");
      await writeFile(join(dir, "b"), lf(input.base), "utf8");
      await writeFile(join(dir, "t"), lf(input.theirs), "utf8");
      const out = await this.git(["merge-file", "-p", "--union", "o", "b", "t"], {
        cwd: dir,
        allowFailure: true,
      });
      if (out.exitCode < 0 || out.exitCode > 127) {
        throw new Error(`git merge-file failed (exit ${out.exitCode}): ${out.stderr.trim()}`);
      }
      return input.theirs.includes("\r\n") ? out.stdout.replace(/\n/g, "\r\n") : out.stdout;
    } finally {
      await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  /** The best common ancestor of two commits (`git merge-base`), or undefined when there is none. */
  async mergeBase(project: Project, input: { a: string; b: string }): Promise<string | undefined> {
    checkRef(input.a);
    checkRef(input.b);
    const out = await this.git(["merge-base", input.a, input.b], {
      cwd: project.location,
      allowFailure: true,
    });
    if (out.exitCode === 1) return undefined;
    if (out.exitCode !== 0) {
      throw new Error(`git merge-base ${input.a} ${input.b} failed: ${out.stderr.trim()}`);
    }
    return out.stdout.trim() || undefined;
  }

  /**
   * The first-parent commits of the default branch from `from` to `to`, oldest first, with their
   * committer emails, and whether `to` descends from `from` (design 5.9). Read-only.
   */
  async defaultBranchMoves(
    project: Project,
    input: { from: string; to: string },
  ): Promise<{
    forward: boolean;
    commits: { sha: string; committerEmail: string; subject: string; parents: string[] }[];
  }> {
    checkRef(input.from);
    checkRef(input.to);
    const cwd = project.location;
    const forward = await this.isAncestor(cwd, input.from, input.to);
    const out = await this.git(
      [
        "log",
        "--first-parent",
        "--reverse",
        "--format=%H%x1f%ce%x1f%P%x1f%s%x1e",
        `${input.from}..${input.to}`,
      ],
      { cwd },
    );
    const commits = out.stdout
      .split("\x1e")
      .map((r) => r.trim())
      .filter((r) => r.length > 0)
      .map((r) => {
        const [sha, email, parents, subject] = r.split("\x1f");
        return {
          sha: sha as string,
          committerEmail: email ?? "",
          subject: subject ?? "",
          parents: (parents ?? "").split(" ").filter(Boolean),
        };
      });
    return { forward, commits };
  }

  // Milestone 8 package 4: no factory traces in the product.

  /** The reflog subjects of a branch, newest first, down to the entry that set it to `sinceSha`. */
  async branchLog(
    project: Project,
    input: { branch: string; sinceSha: string },
  ): Promise<string[] | undefined> {
    checkRef(input.branch);
    checkRef(input.sinceSha);
    const out = await this.git(
      ["reflog", "show", "--format=%H%x1f%gs%x1e", `refs/heads/${input.branch}`, "--"],
      { cwd: project.location, allowFailure: true },
    );
    if (out.exitCode !== 0) return undefined;
    const subjects: string[] = [];
    for (const record of out.stdout.split("\x1e")) {
      const row = record.replace(/^\s+/, "");
      if (row === "") continue;
      const [sha, subject] = row.split("\x1f");
      if (sha === input.sinceSha) return subjects;
      subjects.push(subject ?? "");
    }
    return subjects;
  }

  /**
   * The product repo's own git identity, as git reads it there (the repo's config, then the
   * Operator's global config), or undefined when a part is unset. Never writes config.
   */
  async repoIdentity(project: Project): Promise<GitIdentity | undefined> {
    const read = async (key: string) => {
      const result = await this.git(["config", "--get", key], {
        cwd: project.location,
        allowFailure: true,
      });
      return result.exitCode === 0 ? result.stdout.trim() : "";
    };
    const name = await read("user.name");
    const email = await read("user.email");
    return name && email ? { name, email } : undefined;
  }

  /**
   * The commits of the workspace branch after `sinceSha` on its first-parent chain, oldest first,
   * with full messages: the branch's own commits, not those a merge brought in. Read-only.
   */
  async commitMessages(ws: Workspace, sinceSha: string): Promise<CommitMessage[]> {
    checkRef(sinceSha);
    const out = await this.git(
      [
        "log",
        "--first-parent",
        "--topo-order",
        "--reverse",
        "--format=%H%x1f%P%x1f%B%x1e",
        `${sinceSha}..HEAD`,
      ],
      { cwd: ws.path },
    );
    return out.stdout
      .split("\x1e")
      .map((r) => r.replace(/^\n+/, ""))
      .filter((r) => r.trim().length > 0)
      .map((r) => {
        const [sha, parents, ...rest] = r.split("\x1f");
        return {
          sha: (sha as string).trim(),
          parents: (parents ?? "").split(" ").filter(Boolean),
          message: rest.join("\x1f"),
        };
      });
  }

  /**
   * Recreates the commits after `sinceSha` with new messages (milestone 8 item 24). Only on the
   * workspace's own branch, only for a linear range that no other ref holds, only with a clean
   * worktree; trees, parents order, and dates stay, so the content is byte for byte the same.
   */
  async rewriteCommitMessages(
    ws: Workspace,
    input: {
      sinceSha: string;
      expectedHeadSha: string;
      messages: Record<string, string>;
      author?: GitIdentity;
    },
  ): ReturnType<NonNullable<ProjectHost["rewriteCommitMessages"]>> {
    checkRef(input.sinceSha);
    checkRef(input.expectedHeadSha);
    checkRef(ws.branch);
    const cwd = ws.path;
    const branchRef = `refs/heads/${ws.branch}`;
    const symbolic = await this.git(["symbolic-ref", "-q", "HEAD"], { cwd, allowFailure: true });
    const defaultBranch = await this.defaultBranch(cwd);
    if (symbolic.stdout.trim() !== branchRef || ws.branch === defaultBranch) {
      return {
        status: "refused",
        reason: "moved",
        detail: `HEAD of ${cwd} is not the task branch ${ws.branch}`,
      };
    }
    const head = await this.gitOut(["rev-parse", "HEAD"], { cwd });
    if (head !== input.expectedHeadSha) {
      return {
        status: "refused",
        reason: "moved",
        detail: `${ws.branch} is at ${head}, not ${input.expectedHeadSha}`,
      };
    }
    if (await this.mergeInProgress(cwd)) {
      return { status: "refused", reason: "dirty", detail: "a merge is in progress" };
    }
    const status = await this.git(
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=normal"],
      { cwd },
    );
    const dirty = parseStatusZ(status.stdout);
    if (dirty.length > 0) {
      return {
        status: "refused",
        reason: "dirty",
        detail: `the working tree has changes: ${dirty.slice(0, 10).join(", ")}`,
      };
    }
    const since = await this.gitOut(["rev-parse", "--verify", `${input.sinceSha}^{commit}`], {
      cwd,
    });
    if (!(await this.isAncestor(cwd, since, head))) {
      return {
        status: "refused",
        reason: "not_linear",
        detail: `${since} is not an ancestor of ${head}`,
      };
    }
    const lines = splitLines(
      await this.gitOut(["rev-list", "--reverse", "--parents", `${since}..${head}`], { cwd }),
    );
    const chain: string[] = [];
    let expectedParent = since;
    for (const line of lines) {
      const [sha, ...parents] = line.trim().split(" ");
      if (parents.length !== 1 || parents[0] !== expectedParent) {
        return {
          status: "refused",
          reason: "not_linear",
          detail: `${sha} is not a single-parent commit on top of ${expectedParent}`,
        };
      }
      chain.push(sha as string);
      expectedParent = sha as string;
    }
    if (chain.length === 0) return { status: "rewritten", headSha: head, rewritten: [] };
    // A commit any other ref holds was merged, delivered, or kept: it is never rewritten. The
    // oldest commit of the range is held by every ref that holds any of them.
    const holders = splitLines(
      await this.gitOut(["for-each-ref", "--contains", chain[0] as string, "--format=%(refname)"], {
        cwd,
      }),
    )
      // Another task's own branch may hold a byte-identical commit (same parent, tree, author,
      // second, and message). Rewording moves only this task's branch, so that is no reason to
      // refuse; the default branch, tags, remotes, and delivery refs still are.
      .filter((ref) => ref !== branchRef && !/^refs\/heads\/factory\/T-\d+/.test(ref));
    if (holders.length > 0) {
      return {
        status: "refused",
        reason: "shared",
        detail: `commits of this unit are also on ${holders.slice(0, 5).join(", ")}`,
      };
    }

    await mkdir(this.tempDir, { recursive: true });
    const dir = await mkdtemp(join(this.tempDir, "commit-msg-"));
    const rewritten: { from: string; to: string }[] = [];
    let parent = since;
    let changed = false;
    try {
      for (const [i, sha] of chain.entries()) {
        const wanted = input.messages[sha];
        if (!changed && wanted === undefined) {
          parent = sha;
          continue;
        }
        changed = true;
        const raw = await this.git(["cat-file", "commit", sha], { cwd });
        const commit = parseRawCommit(raw.stdout);
        const file = join(dir, `${i}.txt`);
        await writeFile(file, wanted ?? commit.message, "utf8");
        const who = input.author;
        const env: Record<string, string> = {
          GIT_AUTHOR_NAME: who?.name ?? commit.author.name,
          GIT_AUTHOR_EMAIL: who?.email ?? commit.author.email,
          GIT_AUTHOR_DATE: commit.author.date,
          GIT_COMMITTER_NAME: who?.name ?? commit.committer.name,
          GIT_COMMITTER_EMAIL: who?.email ?? commit.committer.email,
          GIT_COMMITTER_DATE: commit.committer.date,
        };
        const created = await this.gitOut(["commit-tree", commit.tree, "-p", parent, "-F", file], {
          cwd,
          env,
        });
        rewritten.push({ from: sha, to: created });
        parent = created;
      }
    } finally {
      await rm(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    if (!changed) return { status: "rewritten", headSha: head, rewritten: [] };
    // Compare-and-swap: refused when the branch moved since it was read.
    await this.git(["update-ref", "-m", "reword commits", branchRef, parent, head], { cwd });
    return { status: "rewritten", headSha: parent, rewritten };
  }

  /** Removes the temporary merge worktree, also one left by a crash. */
  private async dropMergeWorktree(cwd: string, path: string): Promise<void> {
    const entry = existsSync(path) ? await this.findWorktree(cwd, path) : undefined;
    if (entry) await this.git(["worktree", "remove", "--force", entry.path], { cwd });
    if (existsSync(path)) await rm(path, { recursive: true, force: true });
    await this.git(["worktree", "prune"], { cwd });
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const real = realpathSync.native(resolve(p));
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}
