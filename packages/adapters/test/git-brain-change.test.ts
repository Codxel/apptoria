import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  brainBranchName,
  brainCommitMessage,
  brainMergeMessage,
  brainWorkspaceId,
  type Project,
} from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

/** Milestone 5 tests G9 and G10: the commit and merge of a brain change in a real repository. */
describe("brain changes on a local git host", () => {
  let base: string;
  let repo: string;
  let host: LocalGitProjectHost;
  let project: Project;

  beforeEach(() => {
    base = tempBase("apptoria-brain-git-");
    repo = makeRepo(base);
    host = new LocalGitProjectHost({ worktreesDir: join(base, "home", "worktrees") });
    project = { tenantId: "local", projectId: "demo", location: repo, createdAt: "" };
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true, maxRetries: 3 });
  });

  const brainWorkspace = () =>
    host.ensureWorkspace(project, {
      taskId: brainWorkspaceId("T-0001"),
      branch: brainBranchName("T-0001"),
    });

  const LESSON = "brain/lessons/2026-12-07-T-0001-run-tests.md";

  describe("G9 commitFiles", () => {
    it("writes and commits only the given paths with the factory identity", async () => {
      const ws = await brainWorkspace();
      writeIn(ws.path, "stray.txt", "not mine\n");
      const result = await host.commitFiles(ws, {
        files: [
          { path: LESSON, text: "# Run tests\n\n- Status: active\n" },
          { path: "brain/glossary.md", text: "## Terms\n\n- **Note**: A text.\n" },
        ],
        message: brainCommitMessage("T-0001"),
      });
      expect(result.changed).toBe(true);
      expect(result.sha).toBe(sh(ws.path, "rev-parse", "HEAD"));
      expect(sh(ws.path, "log", "-1", "--format=%an <%ae>|%cn|%s")).toBe(
        "ApptorIA Factory <factory@apptoria.local>|ApptorIA Factory|Record project notes from T-0001",
      );
      const files = sh(ws.path, "show", "--name-only", "--format=", "HEAD").split("\n").sort();
      expect(files).toEqual(["brain/glossary.md", LESSON]);
      expect(sh(ws.path, "status", "--porcelain")).toBe("?? stray.txt");
    });

    it("returns changed false on the same content", async () => {
      const ws = await brainWorkspace();
      const files = [{ path: LESSON, text: "# Run tests\n" }];
      const first = await host.commitFiles(ws, {
        files,
        message: "Record project notes from T-0001",
      });
      const again = await host.commitFiles(ws, {
        files,
        message: "Record project notes from T-0001",
      });
      expect(again).toEqual({ sha: first.sha, changed: false });
      expect(sh(ws.path, "rev-list", "--count", "main..HEAD")).toBe("1");
    });

    it("discards a leftover commit and untracked files with resetToBase", async () => {
      const ws = await brainWorkspace();
      await host.commitFiles(ws, {
        files: [{ path: "brain/lessons/left-over.md", text: "# Left\n" }],
        message: "Record project notes from T-0001",
      });
      writeIn(ws.path, "brain/lessons/crash.md", "half\n");
      const result = await host.commitFiles(ws, {
        files: [{ path: LESSON, text: "# Run tests\n" }],
        message: "Record project notes from T-0001",
        resetToBase: true,
      });
      expect(result.changed).toBe(true);
      expect(sh(ws.path, "rev-list", "--count", "main..HEAD")).toBe("1");
      expect(sh(ws.path, "rev-parse", "HEAD~1")).toBe(sh(repo, "rev-parse", "main"));
      expect(existsSync(join(ws.path, "brain", "lessons", "left-over.md"))).toBe(false);
      expect(existsSync(join(ws.path, "brain", "lessons", "crash.md"))).toBe(false);
    });

    it("does not run the product's hooks", async () => {
      const marker = join(base, "hook-ran");
      const hook = join(repo, ".git", "hooks", "pre-commit");
      writeFileSync(hook, `#!/bin/sh\necho ran > "${marker.replaceAll("\\", "/")}"\nexit 1\n`, {
        mode: 0o755,
      });
      const ws = await brainWorkspace();
      const result = await host.commitFiles(ws, {
        files: [{ path: LESSON, text: "# Run tests\n" }],
        message: "Record project notes from T-0001",
      });
      expect(result.changed).toBe(true);
      expect(existsSync(marker)).toBe(false);
    });

    it("refuses paths outside the repository", async () => {
      const ws = await brainWorkspace();
      for (const path of ["../x.md", "/etc/x", "C:/x", ".git/config", "brain//x.md", ""]) {
        await expect(
          host.commitFiles(ws, { files: [{ path, text: "x" }], message: "m" }),
          path,
        ).rejects.toThrow(/relative to the repository root/);
      }
    });
  });

  describe("G10 the whole brain change", () => {
    it("commits on factory/brain/T-0001 beside factory/T-0001-brain and merges with untracked files", async () => {
      sh(repo, "branch", "factory/T-0001-brain");
      const ws = await brainWorkspace();
      expect(ws.branch).toBe("factory/brain/T-0001");
      expect(ws.path.endsWith("T-0001-brain")).toBe(true);
      const { sha } = await host.commitFiles(ws, {
        files: [{ path: LESSON, text: "# Run tests\n" }],
        message: brainCommitMessage("T-0001"),
        resetToBase: true,
      });
      writeIn(repo, "notes-untracked.txt", "the Operator's file\n");
      const merged = await host.merge(project, {
        branch: ws.branch,
        expectedHeadSha: sha,
        message: brainMergeMessage("T-0001"),
      });
      expect(merged.status).toBe("merged");
      expect(sh(repo, "log", "-1", "--format=%s", "main")).toBe("Merge project notes from T-0001");
      // The checkout may convert line endings (core.autocrlf on Windows); the committed blob is LF.
      expect(readFileSync(join(repo, ...LESSON.split("/")), "utf8").replace(/\r\n/g, "\n")).toBe(
        "# Run tests\n",
      );
      expect(sh(repo, "cat-file", "-p", `main:${LESSON}`)).toBe("# Run tests");
      expect(readFileSync(join(repo, "notes-untracked.txt"), "utf8")).toBe("the Operator's file\n");
      await host.removeWorkspace(project, ws, {
        deleteBranchIfEmpty: false,
        deleteBranchIfMerged: true,
      });
      expect(await host.branchSha(project, "factory/brain/T-0001")).toBeUndefined();
      expect(await host.branchSha(project, "factory/T-0001-brain")).toBeDefined();
      expect(existsSync(ws.path)).toBe(false);
    });

    it("refuses a dirty main tree and a conflict, leaving every tree as it was", async () => {
      writeIn(repo, "brain/glossary.md", "## Terms\n\n- **Tag**: A label.\n");
      sh(repo, "add", "-A");
      sh(repo, "commit", "-m", "docs: glossary");
      const ws = await brainWorkspace();
      const { sha } = await host.commitFiles(ws, {
        files: [
          {
            path: "brain/glossary.md",
            text: "## Terms\n\n- **Tag**: A label.\n- **Note**: A text.\n",
          },
        ],
        message: brainCommitMessage("T-0001"),
      });
      const mainBefore = sh(repo, "rev-parse", "main");

      writeIn(repo, "README.md", "# Edited by hand\n");
      const dirty = await host.merge(project, {
        branch: ws.branch,
        expectedHeadSha: sha,
        message: brainMergeMessage("T-0001"),
      });
      expect(dirty).toMatchObject({ status: "refused", reason: "dirty" });
      expect(sh(repo, "rev-parse", "main")).toBe(mainBefore);
      expect(readFileSync(join(repo, "README.md"), "utf8")).toBe("# Edited by hand\n");
      sh(repo, "checkout", "--", "README.md");

      writeIn(repo, "brain/glossary.md", "## Terms\n\n- **Tag**: A label edited by hand.\n");
      sh(repo, "commit", "-am", "docs: edit glossary");
      const mainAfterEdit = sh(repo, "rev-parse", "main");
      const conflict = await host.merge(project, {
        branch: ws.branch,
        expectedHeadSha: sha,
        message: brainMergeMessage("T-0001"),
      });
      expect(conflict).toMatchObject({ status: "refused", reason: "conflict" });
      expect(sh(repo, "rev-parse", "main")).toBe(mainAfterEdit);
      expect(sh(repo, "status", "--porcelain")).toBe("");
      expect(sh(ws.path, "rev-parse", "HEAD")).toBe(sha);
      expect(sh(ws.path, "status", "--porcelain")).toBe("");
    });

    it("removes an unmerged brain branch with deleteBranch", async () => {
      const ws = await brainWorkspace();
      await host.commitFiles(ws, {
        files: [{ path: LESSON, text: "# Run tests\n" }],
        message: brainCommitMessage("T-0001"),
      });
      await host.removeWorkspace(project, ws, {
        deleteBranchIfEmpty: false,
        deleteBranchIfMerged: true,
      });
      expect(await host.branchSha(project, ws.branch)).toBeDefined();
      await host.removeWorkspace(project, ws, { deleteBranchIfEmpty: false, deleteBranch: true });
      expect(await host.branchSha(project, ws.branch)).toBeUndefined();
      expect(sh(repo, "worktree", "list").split("\n")).toHaveLength(1);
    });
  });
});
