import { rmSync } from "node:fs";
import { join } from "node:path";
import type { Project, Workspace } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalGitProjectHost, parseRawCommit } from "../src/git/local-git-project-host.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

/**
 * Milestone 8 package 4 on real repositories: the neutral author (item 25) and the rewording of a
 * unit's commit messages with git plumbing (item 24), on Linux and Windows.
 */

const BRANCH = "factory/T-0001-traces";
const AUTHOR = { name: "Dev Team", email: "team@example.com" };

let base: string;
let repo: string;
let host: LocalGitProjectHost;
let project: Project;

beforeEach(() => {
  base = tempBase("apptoria-traces-");
  repo = makeRepo(base);
  host = new LocalGitProjectHost({ worktreesDir: join(base, "home", "worktrees") });
  project = { tenantId: "local", projectId: "demo", location: repo, createdAt: "" };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

function commit(cwd: string, files: Record<string, string>, message: string): string {
  for (const [rel, text] of Object.entries(files)) writeIn(cwd, rel, text);
  sh(cwd, "add", "-A");
  sh(cwd, "-c", `core.hooksPath=${join(base, "no-hooks")}`, "commit", "-q", "-m", message);
  return sh(cwd, "rev-parse", "HEAD");
}

const tree = (cwd: string, rev: string) => sh(cwd, "rev-parse", `${rev}^{tree}`);
const message = (cwd: string, rev: string) => sh(cwd, "log", "-1", "--format=%B", rev);
const who = (cwd: string, rev: string) => sh(cwd, "log", "-1", "--format=%an <%ae>|%cn <%ce>", rev);

async function workspace(): Promise<Workspace> {
  return host.ensureWorkspace(project, { taskId: "T-0001", branch: BRANCH });
}

describe("the neutral author (item 25)", () => {
  it("reads the repo's own identity without writing config", async () => {
    const config = sh(repo, "config", "--local", "--list");
    expect(await host.repoIdentity(project)).toEqual({ name: "Test", email: "test@example.com" });
    expect(sh(repo, "config", "--local", "--list")).toBe(config);
  });

  it("is undefined when the repo has no identity of its own", async () => {
    sh(repo, "config", "--unset", "user.email");
    sh(repo, "config", "--unset", "user.name");
    // A global identity may exist on the machine; only a full pair counts.
    const identity = await host.repoIdentity(project);
    if (identity !== undefined) {
      expect(identity.name).not.toBe("");
      expect(identity.email).not.toBe("");
    }
  });

  it("signs a commit of commitFiles, a merge, and a merge of the default branch with it", async () => {
    const ws = await workspace();
    const committed = await host.commitFiles(ws, {
      files: [{ path: "src/a.txt", text: "a\n" }],
      message: "feat: a",
      author: AUTHOR,
    });
    expect(who(ws.path, committed.sha)).toBe(
      "Dev Team <team@example.com>|Dev Team <team@example.com>",
    );
    const tip = commit(repo, { "docs/b.md": "b\n" }, "docs: b");
    const into = await host.mergeDefaultInto(ws, { targetSha: tip, author: AUTHOR });
    expect(into.status).toBe("merged");
    expect(message(ws.path, "HEAD")).toBe("Merge main");
    expect(who(ws.path, "HEAD")).toBe("Dev Team <team@example.com>|Dev Team <team@example.com>");
    const head = sh(ws.path, "rev-parse", "HEAD");
    const merged = await host.merge(project, {
      branch: BRANCH,
      expectedHeadSha: head,
      message: "Merge: Add a",
      author: AUTHOR,
    });
    expect(merged.status).toBe("merged");
    expect(who(repo, "main")).toBe("Dev Team <team@example.com>|Dev Team <team@example.com>");
    // Nothing was written to the repo's config.
    expect(sh(repo, "config", "--local", "--get", "user.email")).toBe("test@example.com");
  });

  it("lists a branch's reflog subjects down to a sha", async () => {
    const before = sh(repo, "rev-parse", "main");
    commit(repo, { "a.txt": "a\n" }, "feat: a");
    commit(repo, { "b.txt": "b\n" }, "feat: b");
    const log = await host.branchLog(project, { branch: "main", sinceSha: before });
    expect(log).toEqual(["commit: feat: b", "commit: feat: a"]);
    expect(await host.branchLog(project, { branch: "nope", sinceSha: before })).toBeUndefined();
  });
});

describe("rewording a unit's commit messages (item 24)", () => {
  it("parses a raw commit object", () => {
    const raw =
      "tree abc\nparent def\nauthor A B <a@b> 1700000000 +0100\ncommitter C <c@d> 1700000001 -0500\n\nfeat: x\n\nbody\n";
    expect(parseRawCommit(raw)).toEqual({
      tree: "abc",
      author: { name: "A B", email: "a@b", date: "@1700000000 +0100" },
      committer: { name: "C", email: "c@d", date: "@1700000001 -0500" },
      message: "feat: x\n\nbody\n",
    });
    expect(() => parseRawCommit("parent x\n\nmsg")).toThrow();
  });

  it("lists the unit's own commits with full messages, oldest first", async () => {
    const ws = await workspace();
    const start = sh(ws.path, "rev-parse", "HEAD");
    const a = commit(ws.path, { "a.txt": "a\n" }, "feat: a\n\nCo-Authored-By: X <x@y>");
    const b = commit(ws.path, { "b.txt": "b\n" }, "feat: b");
    const listed = await host.commitMessages(ws, start);
    expect(listed.map((c) => c.sha)).toEqual([a, b]);
    expect(listed[0]?.parents).toEqual([start]);
    expect(listed[0]?.message).toContain("Co-Authored-By: X <x@y>");
  });

  it("recreates the commits with the same trees, keeps earlier hashes, and moves the branch", async () => {
    const ws = await workspace();
    const earlier = commit(ws.path, { "e.txt": "e\n" }, "feat(T-0001): an earlier unit");
    const start = sh(ws.path, "rev-parse", "HEAD");
    const a = commit(ws.path, { "a.txt": "a\n" }, "feat(T-0001): a\n\nCo-Authored-By: X <x@y>");
    const b = commit(ws.path, { "b.txt": "b\n" }, "feat: b");
    const c = commit(ws.path, { "c.txt": "c\n" }, "fix: c\n\nGenerated with a tool");
    const trees = [a, b, c].map((s) => tree(ws.path, s));
    const result = await host.rewriteCommitMessages(ws, {
      sinceSha: start,
      expectedHeadSha: c,
      messages: { [a]: "feat: a\n", [c]: "fix: c\n" },
      author: AUTHOR,
    });
    if (result.status !== "rewritten") throw new Error(JSON.stringify(result));
    expect(result.rewritten.map((r) => r.from)).toEqual([a, b, c]);
    const after = result.rewritten.map((r) => r.to);
    // Same trees, same order, new messages, the neutral author; the earlier unit is untouched.
    expect(after.map((s) => tree(ws.path, s))).toEqual(trees);
    expect(after.map((s) => message(ws.path, s))).toEqual(["feat: a", "feat: b", "fix: c"]);
    expect(who(ws.path, after[0] as string)).toBe(
      "Dev Team <team@example.com>|Dev Team <team@example.com>",
    );
    expect(sh(ws.path, "rev-parse", `${after[0]}^`)).toBe(start);
    expect(start).toBe(earlier);
    expect(message(ws.path, earlier)).toBe("feat(T-0001): an earlier unit");
    expect(sh(ws.path, "rev-parse", "HEAD")).toBe(result.headSha);
    expect(sh(ws.path, "rev-parse", BRANCH)).toBe(result.headSha);
    expect(sh(ws.path, "status", "--porcelain")).toBe("");
    // The author dates stay.
    expect(sh(ws.path, "log", "-1", "--format=%at", after[2] as string)).toBe(
      sh(ws.path, "log", "-1", "--format=%at", c),
    );
  });

  it("starts at the first commit that changes, so commits before it keep their hashes", async () => {
    const ws = await workspace();
    const start = sh(ws.path, "rev-parse", "HEAD");
    const a = commit(ws.path, { "a.txt": "a\n" }, "feat: a");
    const b = commit(ws.path, { "b.txt": "b\n" }, "feat(T-0001): b");
    const result = await host.rewriteCommitMessages(ws, {
      sinceSha: start,
      expectedHeadSha: b,
      messages: { [b]: "feat: b\n" },
    });
    if (result.status !== "rewritten") throw new Error(JSON.stringify(result));
    expect(result.rewritten.map((r) => r.from)).toEqual([b]);
    expect(sh(ws.path, "rev-parse", "HEAD^")).toBe(a);
    // Without an author, the commit's own people stay.
    expect(who(ws.path, "HEAD")).toBe("Test <test@example.com>|Test <test@example.com>");
  });

  it("refuses a dirty worktree and changes nothing", async () => {
    const ws = await workspace();
    const start = sh(ws.path, "rev-parse", "HEAD");
    const a = commit(ws.path, { "a.txt": "a\n" }, "feat(T-0001): a");
    writeIn(ws.path, "a.txt", "changed\n");
    const result = await host.rewriteCommitMessages(ws, {
      sinceSha: start,
      expectedHeadSha: a,
      messages: { [a]: "feat: a\n" },
    });
    expect(result).toMatchObject({ status: "refused", reason: "dirty" });
    expect(sh(ws.path, "rev-parse", "HEAD")).toBe(a);
  });

  it("refuses a range with a merge commit", async () => {
    const ws = await workspace();
    const start = sh(ws.path, "rev-parse", "HEAD");
    commit(ws.path, { "a.txt": "a\n" }, "feat: a");
    const tip = commit(repo, { "m.txt": "m\n" }, "feat: on main");
    await host.mergeDefaultInto(ws, { targetSha: tip });
    const c = commit(ws.path, { "c.txt": "c\n" }, "feat(T-0001): c");
    const result = await host.rewriteCommitMessages(ws, {
      sinceSha: start,
      expectedHeadSha: c,
      messages: { [c]: "feat: c\n" },
    });
    expect(result).toMatchObject({ status: "refused", reason: "not_linear" });
    expect(sh(ws.path, "rev-parse", "HEAD")).toBe(c);
  });

  it("refuses commits that another ref holds (merged or delivered)", async () => {
    const ws = await workspace();
    const start = sh(ws.path, "rev-parse", "HEAD");
    const a = commit(ws.path, { "a.txt": "a\n" }, "feat(T-0001): a");
    sh(repo, "update-ref", "refs/apptoria/delivery/main", a);
    const result = await host.rewriteCommitMessages(ws, {
      sinceSha: start,
      expectedHeadSha: a,
      messages: { [a]: "feat: a\n" },
    });
    expect(result).toMatchObject({ status: "refused", reason: "shared" });
    expect(sh(ws.path, "rev-parse", "HEAD")).toBe(a);
  });

  it("rewords a commit that another task branch also holds, and leaves that branch alone", async () => {
    const ws = await workspace();
    const start = sh(ws.path, "rev-parse", "HEAD");
    const a = commit(ws.path, { "a.txt": "a\n" }, "feat(T-0001): a");
    sh(repo, "update-ref", "refs/heads/factory/T-0002-twin", a);
    const result = await host.rewriteCommitMessages(ws, {
      sinceSha: start,
      expectedHeadSha: a,
      messages: { [a]: "feat: a\n" },
    });
    expect(result).toMatchObject({ status: "rewritten" });
    expect(sh(ws.path, "rev-parse", "HEAD")).not.toBe(a);
    expect(sh(repo, "rev-parse", "refs/heads/factory/T-0002-twin")).toBe(a);
  });

  it("refuses when the branch moved, and never works on the default branch", async () => {
    const ws = await workspace();
    const start = sh(ws.path, "rev-parse", "HEAD");
    const a = commit(ws.path, { "a.txt": "a\n" }, "feat(T-0001): a");
    const moved = await host.rewriteCommitMessages(ws, {
      sinceSha: start,
      expectedHeadSha: start,
      messages: { [a]: "feat: a\n" },
    });
    expect(moved).toMatchObject({ status: "refused", reason: "moved" });
    const onMain: Workspace = { ...ws, path: repo, branch: "main" };
    const main = sh(repo, "rev-parse", "main");
    const refused = await host.rewriteCommitMessages(onMain, {
      sinceSha: main,
      expectedHeadSha: main,
      messages: {},
    });
    expect(refused).toMatchObject({ status: "refused", reason: "moved" });
  });
});
