import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

/** G5 (milestone 4 design 4.1): how a reviewed head relates to the default branch. */
describe("LocalGitProjectHost.mergeReadiness", () => {
  let base: string;
  let repo: string;
  let host: LocalGitProjectHost;
  let project: Project;
  const branch = "factory/T-0001-copy";

  beforeEach(() => {
    base = tempBase("apptoria-readiness-");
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

  function commit(cwd: string, rel: string, text: string, message: string): string {
    writeIn(cwd, rel, text);
    sh(cwd, "add", "-A");
    sh(cwd, "commit", "-m", message);
    return sh(cwd, "rev-parse", "HEAD");
  }

  async function taskHead(): Promise<string> {
    const ws = await host.ensureWorkspace(project, { taskId: "T-0001", branch });
    sh(ws.path, "config", "user.name", "Builder");
    sh(ws.path, "config", "user.email", "b@example.com");
    return commit(ws.path, "src/welcome.txt", "Welcome back\n", "feat(T-0001): copy");
  }

  it("is up to date for a fresh task branch", async () => {
    const head = await taskHead();
    const r = await host.mergeReadiness(project, { headSha: head });
    expect(r).toEqual({
      defaultBranch: "main",
      defaultSha: sh(repo, "rev-parse", "main"),
      upToDate: true,
      alreadyMerged: false,
      behindBy: 0,
    });
  });

  it("counts the commits the head lacks when the default branch moved", async () => {
    const head = await taskHead();
    commit(repo, "docs/a.md", "a\n", "docs: a");
    const moved = commit(repo, "docs/b.md", "b\n", "docs: b");
    const r = await host.mergeReadiness(project, { headSha: head });
    expect(r).toEqual({
      defaultBranch: "main",
      defaultSha: moved,
      upToDate: false,
      alreadyMerged: false,
      behindBy: 2,
    });
  });

  it("reports already merged when the default branch contains the head", async () => {
    const head = await taskHead();
    const merged = await host.merge(project, {
      branch,
      expectedHeadSha: head,
      message: "Merge T-0001: copy",
    });
    expect(merged.status).toBe("merged");
    const r = await host.mergeReadiness(project, { headSha: head });
    expect(r.alreadyMerged).toBe(true);
    expect(r.upToDate).toBe(false);
    expect(r.behindBy).toBe(1);
    expect(r.defaultSha).toBe(sh(repo, "rev-parse", "main"));
  });

  it("treats the default branch tip itself as up to date and already merged", async () => {
    const tip = sh(repo, "rev-parse", "main");
    const r = await host.mergeReadiness(project, { headSha: tip });
    expect(r).toMatchObject({ upToDate: true, alreadyMerged: true, behindBy: 0 });
  });

  it("changes nothing in the repository", async () => {
    const head = await taskHead();
    const before = sh(repo, "for-each-ref", "--format=%(refname) %(objectname)");
    const status = sh(repo, "status", "--porcelain");
    await host.mergeReadiness(project, { headSha: head });
    expect(sh(repo, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(before);
    expect(sh(repo, "status", "--porcelain")).toBe(status);
  });

  it("throws for a head that is not in the repository and for an unsafe ref", async () => {
    await expect(
      host.mergeReadiness(project, { headSha: "0123456789abcdef0123456789abcdef01234567" }),
    ).rejects.toThrow(/is not a commit/);
    await expect(host.mergeReadiness(project, { headSha: "--all" })).rejects.toThrow(
      /Invalid git ref/,
    );
  });
});
