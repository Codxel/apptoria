import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { GIT_LOCK_RETRY_DELAYS_MS, GitError, git, isGitLockError } from "../src/git/git.js";
import { makeRepo, sh, writeIn } from "./git-helpers.js";

describe("git lock retry (G3)", () => {
  it("recognizes lock errors and nothing else", () => {
    expect(
      isGitLockError(
        "fatal: Unable to create '/r/.git/index.lock': File exists.\n\nAnother git process seems to be running in this repository",
      ),
    ).toBe(true);
    expect(isGitLockError("error: could not lock config file: packed-refs.lock")).toBe(true);
    expect(
      isGitLockError("fatal: Unable to create 'C:\\r\\.git\\refs\\heads\\x.lock': File exists."),
    ).toBe(true);
    expect(isGitLockError("fatal: not a git repository")).toBe(false);
    expect(GIT_LOCK_RETRY_DELAYS_MS).toHaveLength(4);
  });

  it("retries while another process holds index.lock, then succeeds", async () => {
    const repo = makeRepo(mkdtempSync(join(tmpdir(), "apptoria-g3-")));
    writeIn(repo, "a.txt", "a\n");
    const lock = join(repo, ".git", "index.lock");
    writeFileSync(lock, "");
    const released = setTimeout(() => rmSync(lock, { force: true }), 200);
    try {
      await git(["add", "a.txt"], { cwd: repo });
    } finally {
      clearTimeout(released);
    }
    expect(sh(repo, "diff", "--cached", "--name-only")).toBe("a.txt");
  });

  it("gives up after five tries", async () => {
    const repo = makeRepo(mkdtempSync(join(tmpdir(), "apptoria-g3-")));
    writeIn(repo, "a.txt", "a\n");
    writeFileSync(join(repo, ".git", "index.lock"), "");
    const started = Date.now();
    const error = await git(["add", "a.txt"], { cwd: repo }).catch((e: unknown) => e);
    const elapsed = Date.now() - started;
    expect(error).toBeInstanceOf(GitError);
    expect((error as GitError).stderr).toMatch(/index\.lock/);
    const waited = GIT_LOCK_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(elapsed).toBeGreaterThanOrEqual(waited - 50);
    // allowFailure still reports the exit code after the retries.
    const result = await git(["add", "a.txt"], { cwd: repo, allowFailure: true });
    expect(result.exitCode).not.toBe(0);
  });

  it("does not retry other failures", async () => {
    const repo = makeRepo(mkdtempSync(join(tmpdir(), "apptoria-g3-")));
    const started = Date.now();
    await expect(git(["rev-parse", "no-such-ref"], { cwd: repo })).rejects.toThrow(GitError);
    // Well under the retry waits, even with a slow git start on Windows.
    const waited = GIT_LOCK_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);
    expect(Date.now() - started).toBeLessThan(waited);
  });
});
