import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Project } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

describe("LocalGitProjectHost", () => {
  let base: string;
  let repo: string;
  let host: LocalGitProjectHost;
  let project: Project;
  const branch = "factory/T-0001-health";

  beforeEach(() => {
    base = tempBase("apptoria-git-");
    repo = makeRepo(base);
    host = new LocalGitProjectHost({ worktreesDir: join(base, "home", "worktrees") });
    project = {
      tenantId: "local",
      projectId: "demo",
      location: repo,
      createdAt: "2026-12-06T00:00:00.000Z",
    };
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  function commitInWorktree(path: string, rel: string, text: string, message: string): void {
    writeIn(path, rel, text);
    sh(path, "add", "-A");
    sh(path, "-c", "user.name=Builder", "-c", "user.email=b@example.com", "commit", "-m", message);
  }

  it("inspects the default branch and head", async () => {
    const info = await host.inspect(project);
    expect(info.defaultBranch).toBe("main");
    expect(info.headSha).toBe(sh(repo, "rev-parse", "main"));
  });

  it("uses the checked out branch when there is no main", async () => {
    const other = join(base, "trunkrepo");
    makeRepo(base, "trunkrepo");
    sh(other, "branch", "-m", "main", "trunk");
    const info = await host.inspect({ ...project, location: other });
    expect(info.defaultBranch).toBe("trunk");
  });

  it("rejects a repo without commits and a folder that is not a repo", async () => {
    const empty = makeRepo(base, "empty", true);
    await expect(host.inspect({ ...project, location: empty })).rejects.toThrow(/no commits/);
    await expect(host.inspect({ ...project, location: join(base, "missing") })).rejects.toThrow(
      /not a git repository/,
    );
  });

  it("rejects a plain folder inside another repo instead of using the outer repo", async () => {
    const nested = join(repo, "sub");
    mkdirSync(nested, { recursive: true });
    await expect(host.inspect({ ...project, location: nested })).rejects.toThrow(
      /inside the repository/,
    );
  });

  it("creates the workspace outside the repo on a new branch from main, idempotently", async () => {
    const mainSha = sh(repo, "rev-parse", "main");
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    expect(ws.path).toBe(join(base, "home", "worktrees", "local", "demo", "T-0001"));
    expect(relative(repo, ws.path).startsWith("..")).toBe(true);
    expect(ws.branch).toBe(branch);
    expect(ws.baseRef).toBe("main");
    expect(ws.baseSha).toBe(mainSha);
    expect(sh(ws.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
    expect(sh(repo, "rev-parse", "--abbrev-ref", "HEAD")).toBe("main");

    commitInWorktree(ws.path, "src/a.ts", "export const a = 1;\n", "feat(T-0001): a");
    const again = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    expect(again).toEqual(ws);
  });

  it("reports head, commits, and changed files; main does not move", async () => {
    const mainSha = sh(repo, "rev-parse", "main");
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    expect(await host.head(ws)).toEqual({ sha: mainSha, clean: true, dirtyFiles: [] });

    commitInWorktree(ws.path, "src/a.ts", "export const a = 1;\n", "feat(T-0001): a");
    commitInWorktree(ws.path, "src/b.ts", "export const b = 2;\n", "feat(T-0001): b");
    writeIn(ws.path, "notes.txt", "dirty\n");

    const head = await host.head(ws);
    expect(head.clean).toBe(false);
    expect(head.dirtyFiles).toEqual(["notes.txt"]);
    expect(head.sha).toBe(sh(ws.path, "rev-parse", "HEAD"));

    const commits = await host.commitsSince(ws, ws.baseSha);
    expect(commits.map((c) => c.subject)).toEqual(["feat(T-0001): a", "feat(T-0001): b"]);
    expect(commits[1]?.sha).toBe(head.sha);
    expect(await host.changedFiles(ws, ws.baseSha)).toEqual(["src/a.ts", "src/b.ts"]);

    expect(await host.branchSha(project, "main")).toBe(mainSha);
    expect(await host.branchSha(project, branch)).toBe(head.sha);
    expect(await host.branchSha(project, "nope")).toBeUndefined();
  });

  it("removes a lock a killed git process left in the worktree, so a commit works again", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    expect(await host.releaseStaleLocks(ws)).toEqual([]);
    const gitDir = resolve(ws.path, sh(ws.path, "rev-parse", "--git-dir"));
    const lock = sh(ws.path, "rev-parse", "--git-path", "index.lock");
    writeFileSync(resolve(ws.path, lock), "");
    writeIn(ws.path, "src/a.ts", "export const a = 1;\n");
    expect(() => sh(ws.path, "add", "-A")).toThrow(/index\.lock/);

    expect(await host.releaseStaleLocks(ws)).toEqual(["index.lock"]);
    expect(existsSync(join(gitDir, "index.lock"))).toBe(false);
    commitInWorktree(ws.path, "src/a.ts", "export const a = 1;\n", "feat(T-0001): a");
    expect((await host.commitsSince(ws, ws.baseSha)).map((c) => c.subject)).toEqual([
      "feat(T-0001): a",
    ]);
    expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
  });

  it("explains a task branch that another worktree already has checked out", async () => {
    const other = join(base, "other-home", "T-0001");
    sh(repo, "worktree", "add", "-b", branch, other, "main");
    await expect(host.ensureWorkspace(project, { taskId: "T-0001", branch })).rejects.toThrow(
      /already checked out in another worktree at .*other-home/,
    );
  });

  it("reads files at base and at head", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    commitInWorktree(ws.path, "README.md", "# Changed\n", "docs(T-0001): readme");
    expect(await host.readFileAt(project, ws.baseSha, "README.md")).toBe("# Demo\n");
    expect(await host.readFileAt(project, branch, "README.md")).toBe("# Changed\n");
    expect(await host.readFileAt(project, "main", "missing.md")).toBeUndefined();
    expect(await host.readFileAt(project, "main", "")).toBeUndefined();
    await expect(host.readFileAt(project, "main", "../x")).rejects.toThrow();
    await expect(host.readFileAt(project, "--output=x", "README.md")).rejects.toThrow();
  });

  it("removes a workspace, keeping a branch with commits", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    commitInWorktree(ws.path, "src/a.ts", "x\n", "feat(T-0001): a");
    await host.removeWorkspace(project, ws, { deleteBranchIfEmpty: true });
    expect(existsSync(ws.path)).toBe(false);
    expect(await host.branchSha(project, branch)).toBeDefined();
  });

  it("removes a workspace and deletes its empty branch when asked", async () => {
    const ws = await host.ensureWorkspace(project, {
      taskId: "T-0002",
      branch: "factory/T-0002-x",
    });
    await host.removeWorkspace(project, ws, { deleteBranchIfEmpty: true });
    expect(existsSync(ws.path)).toBe(false);
    expect(await host.branchSha(project, "factory/T-0002-x")).toBeUndefined();
    expect(await host.branchSha(project, "main")).toBeDefined();
  });

  it("deletes a branch only once the default branch contains it (deleteBranchIfMerged)", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    commitInWorktree(ws.path, "src/a.ts", "x\n", "feat(T-0001): a");
    await host.removeWorkspace(project, ws, {
      deleteBranchIfEmpty: false,
      deleteBranchIfMerged: true,
    });
    expect(existsSync(ws.path)).toBe(false);
    const tip = await host.branchSha(project, branch);
    expect(tip).toBeDefined();
    const merged = await host.merge(project, {
      branch,
      expectedHeadSha: tip as string,
      message: "Merge T-0001: a",
    });
    expect(merged.status).toBe("merged");
    await host.removeWorkspace(project, ws, {
      deleteBranchIfEmpty: false,
      deleteBranchIfMerged: true,
    });
    expect(await host.branchSha(project, branch)).toBeUndefined();
  });

  it("recreates a worktree for an existing branch and refuses the default branch", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    commitInWorktree(ws.path, "src/a.ts", "x\n", "feat(T-0001): a");
    await host.removeWorkspace(project, ws, { deleteBranchIfEmpty: false });
    const again = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    expect(again.baseSha).toBe(ws.baseSha);
    expect(existsSync(join(again.path, "src", "a.ts"))).toBe(true);
    await expect(
      host.ensureWorkspace(project, { taskId: "T-0003", branch: "main" }),
    ).rejects.toThrow(/default branch/);
    await expect(
      host.ensureWorkspace(project, { taskId: "../escape", branch: "factory/x" }),
    ).rejects.toThrow(/Invalid task id/);
  });

  it("diffs added, modified, deleted, renamed, binary, and spaced paths", async () => {
    writeIn(repo, "src/keep.ts", "export const a = 1;\n");
    writeIn(repo, "src/gone.ts", "export const gone = true;\n");
    writeIn(
      repo,
      "src/old name.ts",
      Array.from({ length: 20 }, (_, i) => `export const v${i} = ${i};`).join("\n"),
    );
    sh(repo, "add", "-A");
    sh(repo, "commit", "-m", "chore: base files");
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    const baseSha = sh(ws.path, "rev-parse", "HEAD");

    writeIn(ws.path, "src/keep.ts", "export const a = 2;\nexport const b = 3;\n");
    rmSync(join(ws.path, "src", "gone.ts"));
    sh(ws.path, "mv", "src/old name.ts", "src/new name.ts");
    writeIn(ws.path, "docs/read me.md", "# Hello\n");
    mkdirSync(join(ws.path, "assets"), { recursive: true });
    writeFileSync(
      join(ws.path, "assets", "logo.png"),
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 0]),
    );
    sh(ws.path, "add", "-A");
    sh(ws.path, "-c", "user.name=B", "-c", "user.email=b@example.com", "commit", "-m", "feat: x");

    const diff = await host.diff(ws, baseSha);
    const byPath = new Map(diff.files.map((f) => [f.path, f]));
    expect([...byPath.keys()].sort()).toEqual(
      [
        "assets/logo.png",
        "docs/read me.md",
        "src/gone.ts",
        "src/keep.ts",
        "src/new name.ts",
      ].sort(),
    );
    expect(byPath.get("src/keep.ts")).toEqual({
      path: "src/keep.ts",
      status: "modified",
      additions: 2,
      deletions: 1,
      binary: false,
    });
    expect(byPath.get("src/gone.ts")).toMatchObject({ status: "deleted", deletions: 1 });
    expect(byPath.get("src/new name.ts")).toMatchObject({
      status: "renamed",
      additions: 0,
      deletions: 0,
    });
    expect(byPath.get("docs/read me.md")).toMatchObject({ status: "added", additions: 1 });
    expect(byPath.get("assets/logo.png")).toMatchObject({ status: "added", binary: true });
    expect(diff.patch).toContain("diff --git a/src/keep.ts b/src/keep.ts");
    expect(diff.patch).toContain("+export const b = 3;");
    expect(diff.patch).toContain("rename to src/new name.ts");
    expect(diff.patch).toContain("Binary files");
  });

  it("returns an empty diff when nothing changed and rejects a bad ref", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    const diff = await host.diff(ws, ws.baseSha);
    expect(diff).toEqual({ patch: "", files: [] });
    await expect(host.diff(ws, "--output=x")).rejects.toThrow(/Invalid git ref/);
  });
});
