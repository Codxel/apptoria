import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Project } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

/** Milestone 6 test G11: preview snapshots in a real repository. */
describe("LocalGitProjectHost snapshots (G11)", () => {
  let base: string;
  let repo: string;
  let host: LocalGitProjectHost;
  let project: Project;
  const branch = "factory/T-0001-orders";

  beforeEach(() => {
    base = tempBase("apptoria-snap-");
    repo = makeRepo(base);
    host = new LocalGitProjectHost({ worktreesDir: join(base, "home", "worktrees") });
    project = {
      tenantId: "local",
      projectId: "demo",
      location: repo,
      createdAt: "2026-12-08T00:00:00.000Z",
    };
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  function commitIn(path: string, rel: string, text: string, message: string): string {
    writeIn(path, rel, text);
    sh(path, "add", "-A");
    sh(path, "-c", "user.name=Builder", "-c", "user.email=b@example.com", "commit", "-m", message);
    return sh(path, "rev-parse", "HEAD");
  }

  const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

  it("makes a detached worktree at the commit beside the task worktree, and reuses it", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    const first = commitIn(ws.path, "src/content.txt", "one\n", "feat: one");
    commitIn(ws.path, "src/content.txt", "two\n", "feat: two");

    const snap = await host.ensureSnapshot(project, {
      name: "T-0001-P1",
      sha: first,
      baseSha: ws.baseSha,
    });
    expect(dirname(snap.path)).toBe(dirname(ws.path));
    expect(snap.branch).toBe("");
    expect(snap.baseSha).toBe(ws.baseSha);
    expect(snap.baseRef).toBe("main");
    expect(sh(snap.path, "rev-parse", "HEAD")).toBe(first);
    expect(sh(snap.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(read(join(snap.path, "src", "content.txt"))).toBe("one\n");
    expect(read(join(ws.path, "src", "content.txt"))).toBe("two\n");

    writeIn(snap.path, "data.json", "{}");
    const again = await host.ensureSnapshot(project, {
      name: "T-0001-P1",
      sha: first,
      baseSha: ws.baseSha,
    });
    expect(again.path).toBe(snap.path);
    // The same worktree: an untracked file written there is still present.
    expect(existsSync(join(snap.path, "data.json"))).toBe(true);

    expect((await host.listFiles(snap)).sort()).toEqual(["README.md", "src/content.txt"]);
  });

  it("throws for an unknown commit", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    await expect(
      host.ensureSnapshot(project, { name: "T-0001-P1", sha: "f".repeat(40), baseSha: ws.baseSha }),
    ).rejects.toThrow(/not a commit/);
    await expect(
      host.ensureSnapshot(project, { name: "T-0001-P1", sha: "-x", baseSha: ws.baseSha }),
    ).rejects.toThrow();
  });

  it("does not hold the task branch: it can be deleted with git branch -d after a merge", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    const head = commitIn(ws.path, "src/content.txt", "one\n", "feat: one");
    const snap = await host.ensureSnapshot(project, {
      name: "T-0001-P1",
      sha: head,
      baseSha: ws.baseSha,
    });
    sh(repo, "merge", "--no-ff", "-m", "merge", branch);
    await host.removeWorkspace(project, ws, { deleteBranchIfEmpty: false });
    sh(repo, "branch", "-d", branch);
    expect(await host.branchSha(project, branch)).toBeUndefined();
    expect(existsSync(snap.path)).toBe(true);
  });

  it("removes a snapshot with a node_modules folder inside", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    const head = commitIn(ws.path, "src/content.txt", "one\n", "feat: one");
    const snap = await host.ensureSnapshot(project, {
      name: "T-0001-P1",
      sha: head,
      baseSha: ws.baseSha,
    });
    writeIn(snap.path, "node_modules/pkg/index.js", "module.exports = 1;\n");
    writeIn(snap.path, "node_modules/pkg/package.json", "{}\n");
    writeIn(snap.path, "node_modules/.bin/tool", "#!/bin/sh\n");
    expect(await host.removeSnapshot(project, "T-0001-P1")).toBe(true);
    expect(existsSync(snap.path)).toBe(false);
    expect(sh(repo, "worktree", "list")).not.toContain("T-0001-P1");
    // Removing again is a no-op that still answers true.
    expect(await host.removeSnapshot(project, "T-0001-P1")).toBe(true);
    // The task worktree is untouched.
    expect(existsSync(ws.path)).toBe(true);
  });

  it("builds the snapshot again when the folder is at another commit", async () => {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    const one = commitIn(ws.path, "src/content.txt", "one\n", "feat: one");
    const two = commitIn(ws.path, "src/content.txt", "two\n", "feat: two");
    await host.ensureSnapshot(project, { name: "T-0001-P1", sha: one, baseSha: ws.baseSha });
    const snap = await host.ensureSnapshot(project, {
      name: "T-0001-P1",
      sha: two,
      baseSha: ws.baseSha,
    });
    expect(sh(snap.path, "rev-parse", "HEAD")).toBe(two);
  });
});
