import { existsSync, realpathSync } from "node:fs";
import { mkdir, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { Project, ProjectHost, Workspace } from "@apptoria/core";
import { git, gitOut } from "./git.js";

export type LocalGitProjectHostOptions = {
  /** `<APPTORIA_HOME>/worktrees`, outside every product repo. */
  worktreesDir: string;
};

const SEGMENT = /^[A-Za-z0-9._-]+$/;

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

function splitZ(text: string): string[] {
  return text.split("\0").filter((s) => s.length > 0);
}

/**
 * `ProjectHost` on local git repositories (phase 1). Task worktrees live in
 * `<worktreesDir>/<tenantId>/<projectId>/<taskId>`. Every call is `execFile("git", ...)`; the
 * default branch is never checked out, committed to, or moved.
 */
export class LocalGitProjectHost implements ProjectHost {
  private readonly worktreesDir: string;

  constructor(options: LocalGitProjectHostOptions) {
    this.worktreesDir = resolve(options.worktreesDir);
  }

  workspacePath(project: Project, taskId: string): string {
    checkSegment("tenant id", project.tenantId);
    checkSegment("project id", project.projectId);
    checkSegment("task id", taskId);
    return join(this.worktreesDir, project.tenantId, project.projectId, taskId);
  }

  private async defaultBranch(cwd: string): Promise<string> {
    const main = await git(["show-ref", "--verify", "--quiet", "refs/heads/main"], {
      cwd,
      allowFailure: true,
    });
    if (main.exitCode === 0) return "main";
    const list = parseWorktreeList(await gitOut(["worktree", "list", "--porcelain"], { cwd }));
    const branch = list[0]?.branch;
    if (!branch) throw new Error(`Cannot determine the default branch of ${cwd}`);
    return branch;
  }

  async inspect(project: Project): Promise<{ defaultBranch: string; headSha: string }> {
    const cwd = project.location;
    const fail = (detail: string) =>
      new Error(`${cwd} is not a git repository with at least one commit (${detail})`);
    if (!existsSync(cwd)) throw fail("folder not found");
    const inside = await git(["rev-parse", "--is-inside-work-tree"], { cwd, allowFailure: true });
    if (inside.exitCode !== 0 || inside.stdout.trim() !== "true") throw fail("not a work tree");
    // A folder inside another repo (for example under the factory's own clone, where the data
    // folder lives) would otherwise resolve to that outer repo. Only a repo's root counts.
    const top = await gitOut(["rev-parse", "--show-toplevel"], { cwd });
    if (!samePath(top.trim(), cwd)) throw fail(`it is inside the repository at ${top.trim()}`);
    const head = await git(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"], {
      cwd,
      allowFailure: true,
    });
    if (head.exitCode !== 0) throw fail("no commits");
    const defaultBranch = await this.defaultBranch(cwd);
    const headSha = await gitOut(
      ["rev-parse", "--verify", `refs/heads/${defaultBranch}^{commit}`],
      {
        cwd,
      },
    );
    return { defaultBranch, headSha };
  }

  private async findWorktree(cwd: string, path: string): Promise<WorktreeEntry | undefined> {
    const list = parseWorktreeList(await gitOut(["worktree", "list", "--porcelain"], { cwd }));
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
    await gitOut(["check-ref-format", "--branch", branch], { cwd });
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
      await git(["worktree", "prune"], { cwd });
      await mkdir(dirname(path), { recursive: true });
      if (branchExists) {
        await git(["worktree", "add", path, branch], { cwd });
      } else {
        await git(["worktree", "add", "-b", branch, path, defaultBranch], { cwd });
      }
    }
    const baseSha = await gitOut(
      ["merge-base", `refs/heads/${defaultBranch}`, `refs/heads/${branch}`],
      {
        cwd,
      },
    );
    return { path, branch, baseRef: defaultBranch, baseSha };
  }

  async head(ws: Workspace): Promise<{ sha: string; clean: boolean; dirtyFiles: string[] }> {
    const sha = await gitOut(["rev-parse", "HEAD"], { cwd: ws.path });
    const status = await git(
      ["-c", "core.quotePath=false", "status", "--porcelain=v1", "-z", "--untracked-files=all"],
      { cwd: ws.path },
    );
    const dirtyFiles = parseStatusZ(status.stdout);
    return { sha, clean: dirtyFiles.length === 0, dirtyFiles };
  }

  async commitsSince(ws: Workspace, sinceSha: string): Promise<{ sha: string; subject: string }[]> {
    checkRef(sinceSha);
    const out = await git(["log", "--reverse", "--format=%H%x1f%s%x1e", `${sinceSha}..HEAD`], {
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
    const out = await git(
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
      git([...base, ...range], { cwd: ws.path }),
      git([...base, "--numstat", "-z", ...range], { cwd: ws.path }),
      git([...base, "--name-status", "-z", ...range], { cwd: ws.path }),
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
    const type = await git(["cat-file", "-t", spec], { cwd: project.location, allowFailure: true });
    if (type.exitCode !== 0 || type.stdout.trim() !== "blob") return undefined;
    return (await git(["cat-file", "blob", spec], { cwd: project.location })).stdout;
  }

  async branchSha(project: Project, branch: string): Promise<string | undefined> {
    checkRef(branch);
    const out = await git(["rev-parse", "--verify", "--quiet", `refs/heads/${branch}^{commit}`], {
      cwd: project.location,
      allowFailure: true,
    });
    const sha = out.stdout.trim();
    return out.exitCode === 0 && sha ? sha : undefined;
  }

  async removeWorkspace(
    project: Project,
    ws: Workspace,
    options: { deleteBranchIfEmpty: boolean },
  ): Promise<void> {
    const cwd = project.location;
    const entry = existsSync(ws.path) ? await this.findWorktree(cwd, ws.path) : undefined;
    if (entry) {
      await git(["worktree", "remove", "--force", entry.path], { cwd });
    }
    await git(["worktree", "prune"], { cwd });
    if (!options.deleteBranchIfEmpty) return;
    const defaultBranch = await this.defaultBranch(cwd);
    if (ws.branch === defaultBranch) return;
    const tip = await this.branchSha(project, ws.branch);
    if (!tip) return;
    checkRef(ws.baseSha);
    const count = await gitOut(["rev-list", "--count", `${ws.baseSha}..refs/heads/${ws.branch}`], {
      cwd,
    });
    if (count === "0") {
      await git(["branch", "-D", ws.branch], { cwd });
    }
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const real = realpathSync.native(resolve(p));
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return norm(a) === norm(b);
}
