import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Project } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitError, git } from "../src/git/git.js";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

const BRANCH = "factory/T-0001-health";

let base: string;
let repo: string;
let home: string;
let host: LocalGitProjectHost;
let project: Project;

beforeEach(() => {
  base = tempBase("apptoria-merge-");
  repo = makeRepo(base);
  home = join(base, "home");
  host = new LocalGitProjectHost({ worktreesDir: join(home, "worktrees") });
  project = {
    tenantId: "local",
    projectId: "demo",
    location: repo,
    createdAt: "2026-12-06T00:00:00.000Z",
  };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

/** A commit by the test itself, with hooks off, so only the factory's commands are judged. */
function commit(cwd: string, rel: string, text: string, message: string): string {
  writeIn(cwd, rel, text);
  sh(cwd, "add", "-A");
  sh(cwd, "-c", `core.hooksPath=${join(base, "test-no-hooks")}`, "commit", "-q", "-m", message);
  return sh(cwd, "rev-parse", "HEAD");
}

/** The task worktree with one commit on the task branch; returns its head. */
async function taskWithCommit(rel = "src/health.ts", text = "export const ok = true;\n") {
  const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch: BRANCH });
  const head = commit(ws.path, rel, text, "feat: health");
  return { ws, head };
}

const mergeInput = (head: string) => ({
  branch: BRANCH,
  expectedHeadSha: head,
  message: "Merge T-0001: Add a health check",
});

const worktreePaths = () =>
  sh(repo, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((l) => l.startsWith("worktree "));

describe("ProjectHost.merge (G1)", () => {
  it("merges in the main tree with a merge commit, and a rerun is already_merged", async () => {
    const { head } = await taskWithCommit();
    writeIn(repo, "notes.txt", "untracked files do not block a merge\n");
    const result = await host.merge(project, mergeInput(head));
    expect(result.status).toBe("merged");
    const mergeSha = (result as { mergeSha: string }).mergeSha;
    expect(sh(repo, "rev-parse", "main")).toBe(mergeSha);
    expect(sh(repo, "rev-list", "--parents", "-n", "1", mergeSha).split(" ")).toHaveLength(3);
    expect(sh(repo, "log", "-1", "--format=%s", mergeSha)).toBe("Merge T-0001: Add a health check");
    expect(sh(repo, "log", "-1", "--format=%an", mergeSha)).toBe("ApptorIA Factory");
    expect(existsSync(join(repo, "src", "health.ts"))).toBe(true);

    expect(await host.merge(project, mergeInput(head))).toEqual({
      status: "already_merged",
      mergeSha,
    });
    // Also after the task branch was deleted.
    await host.removeWorkspace(
      project,
      { path: host.workspacePath(project, "T-0001"), branch: BRANCH, baseRef: "main", baseSha: "" },
      { deleteBranchIfEmpty: false },
    );
    sh(repo, "branch", "-D", BRANCH);
    expect(await host.merge(project, mergeInput(head))).toEqual({
      status: "already_merged",
      mergeSha,
    });
  });

  it("merges in a temporary worktree when the default branch is not checked out", async () => {
    const { head } = await taskWithCommit();
    sh(repo, "checkout", "-q", "-b", "dev");
    const before = worktreePaths();
    const result = await host.merge(project, mergeInput(head));
    expect(result.status).toBe("merged");
    expect(sh(repo, "rev-parse", "main")).toBe((result as { mergeSha: string }).mergeSha);
    expect(sh(repo, "merge-base", "--is-ancestor", head, "main")).toBe("");
    // The main tree stays on dev, and the temporary worktree is gone.
    expect(sh(repo, "branch", "--show-current")).toBe("dev");
    expect(existsSync(join(home, "worktrees", "local", "demo", "_merge"))).toBe(false);
    expect(worktreePaths()).toEqual(before);
  });

  it("a conflict is aborted and leaves both trees as they were", async () => {
    const { ws, head } = await taskWithCommit("README.md", "# From the task\n");
    const mainTip = commit(repo, "README.md", "# From main\n", "docs: main");
    const result = await host.merge(project, mergeInput(head));
    expect(result).toMatchObject({ status: "refused", reason: "conflict" });
    expect((result as { detail: string }).detail).toContain("README.md");
    expect(sh(repo, "rev-parse", "main")).toBe(mainTip);
    expect(sh(repo, "status", "--porcelain")).toBe("");
    expect(existsSync(join(repo, ".git", "MERGE_HEAD"))).toBe(false);
    // Line endings may be converted on checkout (core.autocrlf on Windows).
    expect(readFileSync(join(repo, "README.md"), "utf8").replaceAll("\r\n", "\n")).toBe(
      "# From main\n",
    );
    expect(sh(ws.path, "rev-parse", "HEAD")).toBe(head);
    expect(sh(ws.path, "status", "--porcelain")).toBe("");

    // The same in the temporary worktree: refused, and the worktree is removed.
    sh(repo, "checkout", "-q", "-b", "dev");
    const again = await host.merge(project, mergeInput(head));
    expect(again).toMatchObject({ status: "refused", reason: "conflict" });
    expect(sh(repo, "rev-parse", "main")).toBe(mainTip);
    expect(existsSync(join(home, "worktrees", "local", "demo", "_merge"))).toBe(false);
  });

  it("refuses a main tree with modified tracked files and changes nothing", async () => {
    const { head } = await taskWithCommit();
    const mainTip = sh(repo, "rev-parse", "main");
    writeFileSync(join(repo, "README.md"), "# Edited by hand\n");
    const result = await host.merge(project, mergeInput(head));
    expect(result).toMatchObject({ status: "refused", reason: "dirty" });
    expect((result as { detail: string }).detail).toContain("README.md");
    expect(sh(repo, "rev-parse", "main")).toBe(mainTip);
    expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# Edited by hand\n");
  });

  it("refuses a branch that moved after review", async () => {
    const { ws, head } = await taskWithCommit();
    const moved = commit(ws.path, "src/more.ts", "export const more = 1;\n", "feat: more");
    const mainTip = sh(repo, "rev-parse", "main");
    const result = await host.merge(project, mergeInput(head));
    expect(result).toMatchObject({ status: "refused", reason: "branch_moved" });
    expect((result as { detail: string }).detail).toContain(moved);
    expect(sh(repo, "rev-parse", "main")).toBe(mainTip);
  });
});

/** Hook files that append their name to `marker` when git runs them. */
function installHooks(dir: string, marker: string): void {
  mkdirSync(dir, { recursive: true });
  const target = marker.replaceAll("\\", "/");
  for (const name of [
    "post-checkout",
    "pre-commit",
    "prepare-commit-msg",
    "commit-msg",
    "post-commit",
    "pre-merge-commit",
    "post-merge",
    "reference-transaction",
  ]) {
    const file = join(dir, name);
    writeFileSync(file, `#!/bin/sh\necho ${name} >> "${target}"\n`);
    chmodSync(file, 0o755);
  }
}

describe("product git hooks are off for factory git (G4)", () => {
  it("worktree add and merge (main tree and temporary worktree) run no product hook", async () => {
    const marker = join(base, "hook-ran.txt");
    // The product points core.hooksPath into its own tree, which a builder could write.
    installHooks(join(repo, ".githooks"), marker);
    commit(repo, ".githooks/README", "hooks\n", "chore: hooks");
    sh(repo, "config", "core.hooksPath", ".githooks");

    // Control: plain git in this repo does run them on this platform.
    sh(repo, "worktree", "add", "-q", join(base, "control"), "-b", "control");
    expect(existsSync(marker)).toBe(true);
    sh(repo, "worktree", "remove", "--force", join(base, "control"));
    rmSync(marker);

    // A hook planted in the no-hooks folder itself is removed before use.
    installHooks(host.noHooksDir, marker);

    const { head } = await taskWithCommit();
    expect(existsSync(marker)).toBe(false);
    expect(readdirSync(host.noHooksDir)).toEqual([]);
    expect((await host.merge(project, mergeInput(head))).status).toBe("merged");
    expect(existsSync(marker)).toBe(false);

    // The temporary worktree path: worktree add of the default branch, merge, remove.
    sh(repo, "-c", `core.hooksPath=${join(base, "test-no-hooks")}`, "checkout", "-q", "-b", "dev");
    const ws = await host.ensureWorkspace(project, { taskId: "T-0002", branch: "factory/T-0002" });
    const second = commit(ws.path, "src/second.ts", "export const two = 2;\n", "feat: two");
    const result = await host.merge(project, {
      branch: "factory/T-0002",
      expectedHeadSha: second,
      message: "Merge T-0002: Two",
    });
    expect(result.status).toBe("merged");
    expect(existsSync(marker)).toBe(false);
  });
});

describe("GitError scrub (design 12)", () => {
  it("masks token values and URL credentials in the message, args, and stderr", () => {
    const token = "ghp_abcdefghijklmnop";
    const error = new GitError(
      ["push", `https://x-access-token:${token}@github.com/acme/app.git`],
      128,
      `fatal: unable to access 'https://user:hunter2pass@github.com/': token ${token}`,
      { GITHUB_TOKEN: token },
    );
    expect(error.message).not.toContain(token);
    expect(error.message).not.toContain("hunter2pass");
    expect(error.args.join(" ")).not.toContain(token);
    expect(error.stderr).not.toContain("hunter2pass");
    expect(error.message).toContain("***");
  });

  it("git() scrubs with the command's own environment too", async () => {
    const token = "tok_0123456789abcdef";
    const failure = git(["cat-file", "-t", token], {
      cwd: repo,
      env: { PUBLISH_TOKEN: token },
    });
    await expect(failure).rejects.toBeInstanceOf(GitError);
    await expect(failure).rejects.not.toThrow(token);
  });
});
