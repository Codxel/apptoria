import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Project, Workspace } from "@apptoria/core";
import { lockfileCommands } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { installGateHooks } from "../src/git/gate-hook.js";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { LocalCommandRunner } from "../src/process/local-command-runner.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

/**
 * Milestone 7 tests TG1 to TG7: the host methods of the merge-time sync in real repositories, on
 * Linux and Windows. Files are compared as committed blobs or with line endings normalized, since
 * git on Windows may check out CRLF.
 */

const BRANCH = "factory/T-0001-sync";
const BUILDER_ENV = {
  GIT_AUTHOR_NAME: "ApptorIA Builder",
  GIT_COMMITTER_NAME: "ApptorIA Builder",
  GIT_AUTHOR_EMAIL: "builder@apptoria.invalid",
  GIT_COMMITTER_EMAIL: "builder@apptoria.invalid",
};

let base: string;
let repo: string;
let host: LocalGitProjectHost;
let project: Project;

beforeEach(() => {
  base = tempBase("apptoria-sync-");
  repo = makeRepo(base);
  host = new LocalGitProjectHost({ worktreesDir: join(base, "home", "worktrees") });
  project = { tenantId: "local", projectId: "demo", location: repo, createdAt: "" };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

/** A commit with the product's hooks off, so only the command under test runs a hook. */
function commit(cwd: string, files: Record<string, string | null>, message: string): string {
  for (const [rel, text] of Object.entries(files)) {
    if (text === null) sh(cwd, "rm", "-q", "--", rel);
    else writeIn(cwd, rel, text);
  }
  sh(cwd, "add", "-A");
  sh(cwd, "-c", `core.hooksPath=${join(base, "no-hooks")}`, "commit", "-q", "-m", message);
  return sh(cwd, "rev-parse", "HEAD");
}

const blob = (cwd: string, rev: string, path: string) =>
  execFileSync("git", ["show", `${rev}:${path}`], { cwd, encoding: "utf8" });
const parents = (cwd: string, rev = "HEAD") =>
  sh(cwd, "rev-list", "--parents", "-n", "1", rev).split(" ").slice(1);
const read = (path: string) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");

async function workspace(): Promise<Workspace> {
  return host.ensureWorkspace(project, { taskId: "T-0001", branch: BRANCH });
}

const LONG = Array.from({ length: 30 }, (_, i) => `line ${i} of a file that is renamed\n`).join("");

describe("ProjectHost.compare (TG1)", () => {
  it("lists statuses with a rename, limits to a file, a folder, a path with a space, and the patch", async () => {
    const from = commit(
      repo,
      {
        "src/a.ts": "a\n",
        "src/c.ts": "c\n",
        "src/old.ts": LONG,
        "docs/my guide.md": "guide\n",
        "src/x.ts": "x\n",
      },
      "chore: base",
    );
    const to = commit(
      repo,
      {
        "src/a.ts": "a\nmore\n",
        "src/b.ts": "b\n",
        "src/c.ts": null,
        "src/old.ts": null,
        "src/new.ts": LONG,
        "docs/my guide.md": "guide\nmore\n",
        "src/[x].ts": "literal\n",
      },
      "feat: move",
    );
    const all = await host.compare(project, { from, to });
    const byPath = new Map(all.files.map((f) => [f.path, f]));
    expect(byPath.get("src/a.ts")).toMatchObject({
      status: "modified",
      additions: 1,
      deletions: 0,
    });
    expect(byPath.get("src/b.ts")).toMatchObject({ status: "added" });
    expect(byPath.get("src/c.ts")).toMatchObject({ status: "deleted" });
    expect(byPath.get("src/new.ts")).toMatchObject({ status: "renamed", oldPath: "src/old.ts" });
    expect(all.patch).toBeUndefined();

    const one = await host.compare(project, { from, to, paths: ["src/a.ts"], patch: true });
    expect(one.files.map((f) => f.path)).toEqual(["src/a.ts"]);
    expect(one.patch).toContain("+more");
    expect(one.patch).not.toContain("src/b.ts");

    const folder = await host.compare(project, { from, to, paths: ["src"] });
    expect(folder.files.map((f) => f.path).sort()).toEqual(
      ["src/[x].ts", "src/a.ts", "src/b.ts", "src/c.ts", "src/new.ts"].sort(),
    );

    const spaced = await host.compare(project, { from, to, paths: ["docs/my guide.md"] });
    expect(spaced.files.map((f) => f.path)).toEqual(["docs/my guide.md"]);

    // Without regard to letter case, like the claim keys.
    const cased = await host.compare(project, { from, to, paths: ["SRC/A.ts"] });
    expect(cased.files.map((f) => f.path)).toEqual(["src/a.ts"]);

    expect(await host.compare(project, { from, to, paths: [] })).toEqual({ files: [] });
  });

  it("takes a path that looks like a glob literally", async () => {
    const from = sh(repo, "rev-parse", "HEAD");
    const to = commit(repo, { "src/x.ts": "x\n", "src/[x].ts": "literal\n" }, "feat: x");
    const literal = await host.compare(project, { from, to, paths: ["src/[x].ts"] });
    expect(literal.files.map((f) => f.path)).toEqual(["src/[x].ts"]);
    const star = await host.compare(project, { from, to, paths: ["src/*.ts"] });
    expect(star.files).toEqual([]);
  });
});

describe("ProjectHost.mergeDefaultInto (TG2)", () => {
  it("fast-forwards a branch with no commit of its own", async () => {
    const ws = await workspace();
    const tip = commit(repo, { "docs/a.md": "a\n" }, "docs: a");
    const result = await host.mergeDefaultInto(ws, { targetSha: tip });
    expect(result).toEqual({ status: "fast_forwarded", headSha: tip });
    expect(sh(ws.path, "rev-parse", "HEAD")).toBe(tip);
    expect(await host.mergeDefaultInto(ws, { targetSha: tip })).toEqual({
      status: "up_to_date",
      headSha: tip,
    });
  });

  it("makes a merge commit with the factory identity, or leaves it staged with commit false", async () => {
    const ws = await workspace();
    const own = commit(ws.path, { "src/mine.ts": "mine\n" }, "feat: mine");
    const tip = commit(repo, { "src/theirs.ts": "theirs\n" }, "feat: theirs");

    const staged = await host.mergeDefaultInto(ws, {
      targetSha: tip,
      message: "Sync T-0001 with main",
      commit: false,
    });
    expect(staged).toEqual({ status: "ready" });
    expect(sh(ws.path, "rev-parse", "HEAD")).toBe(own);
    expect((await host.mergeState(ws)).inProgress).toBe(true);
    expect(sh(ws.path, "diff", "--cached", "--name-only")).toBe("src/theirs.ts");
    // Called again with the merge in progress, it answers from the index.
    expect(await host.mergeDefaultInto(ws, { targetSha: tip, commit: false })).toEqual({
      status: "ready",
    });
    const concluded = await host.concludeMerge(ws, { message: "Sync T-0001 with main" });
    expect(parents(ws.path, concluded.headSha)).toEqual([own, tip]);
    expect(sh(ws.path, "log", "-1", "--format=%an <%ce>")).toBe(
      "ApptorIA Factory <factory@apptoria.local>",
    );

    const tip2 = commit(repo, { "src/later.ts": "later\n" }, "feat: later");
    const merged = await host.mergeDefaultInto(ws, { targetSha: tip2, message: "Sync again" });
    expect(merged.status).toBe("merged");
    expect(parents(ws.path)).toEqual([concluded.headSha, tip2]);
    expect(sh(ws.path, "log", "-1", "--format=%s")).toBe("Sync again");
  });

  it("lists conflicts and answers the same while the merge is in progress", async () => {
    const ws = await workspace();
    commit(ws.path, { "README.md": "# Mine\n", "src/ok.ts": "ok\n" }, "feat: mine");
    const tip = commit(repo, { "README.md": "# Theirs\n" }, "docs: theirs");
    const result = await host.mergeDefaultInto(ws, { targetSha: tip, commit: false });
    expect(result).toEqual({ status: "conflicts", files: ["README.md"] });
    expect(await host.mergeDefaultInto(ws, { targetSha: tip, commit: false })).toEqual({
      status: "conflicts",
      files: ["README.md"],
    });
  });
});

describe("merge state in a linked worktree (TG3)", () => {
  it("finds MERGE_HEAD in the worktree's own git folder, resolves, and concludes with two parents", async () => {
    const ws = await workspace();
    const own = commit(ws.path, { "src/a.txt": "one\nmine\n", "src/b.txt": "b\n" }, "feat: mine");
    const tip = commit(repo, { "src/a.txt": "one\ntheirs\n" }, "feat: theirs");
    const result = await host.mergeDefaultInto(ws, { targetSha: tip, commit: false });
    expect(result).toEqual({ status: "conflicts", files: ["src/a.txt"] });

    // The merge lives in the linked worktree, not in the main repository.
    expect(existsSync(join(repo, ".git", "MERGE_HEAD"))).toBe(false);
    const gitPath = sh(ws.path, "rev-parse", "--git-path", "MERGE_HEAD").replaceAll("\\", "/");
    expect(gitPath).toContain("worktrees/");
    expect(sh(repo, "status", "--porcelain")).toBe("");

    const state = await host.mergeState(ws, ["src/a.txt", "src/b.txt", "src/missing.txt"]);
    expect(state).toEqual({ inProgress: true, unmerged: ["src/a.txt"], markers: ["src/a.txt"] });
    await expect(host.concludeMerge(ws, { message: "Sync" })).rejects.toThrow(/unmerged/);

    // A marker that is not at the start of a line is not a conflict.
    await host.resolveMergePaths(ws, [
      { path: "src/a.txt", text: "one\nmine <<<<<<< x\ntheirs\n" },
    ]);
    const resolved = await host.mergeState(ws, ["src/a.txt"]);
    expect(resolved).toEqual({ inProgress: true, unmerged: [], markers: [] });

    const done = await host.concludeMerge(ws, { message: "Sync T-0001 with main" });
    expect(parents(ws.path, done.headSha)).toEqual([own, tip]);
    expect(blob(ws.path, "HEAD", "src/a.txt")).toBe("one\nmine <<<<<<< x\ntheirs\n");
    expect(await host.mergeState(ws)).toEqual({ inProgress: false, unmerged: [], markers: [] });
    await expect(host.concludeMerge(ws, { message: "again" })).rejects.toThrow(/No merge/);
  });

  it("refuses a path outside the repository when resolving", async () => {
    const ws = await workspace();
    await expect(host.resolveMergePaths(ws, [{ path: "../x", text: "x" }])).rejects.toThrow();
    await expect(
      host.resolveMergePaths(ws, [{ path: ".git/config", text: "x" }]),
    ).rejects.toThrow();
  });
});

const HOOK_STUB = `import { appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify(process.argv.slice(2)) + "\\n");
process.exit(2);
`;

describe("the builder concludes a conflicted merge with the merge hooks installed (TG4)", () => {
  it("git commit runs pre-commit, not pre-merge-commit", { timeout: 60_000 }, async () => {
    const stubDir = join(base, "factory", "dist");
    mkdirSync(stubDir, { recursive: true });
    writeFileSync(join(stubDir, "main.mjs"), HOOK_STUB);
    const status = await installGateHooks(repo, {
      nodePath: process.execPath,
      cliEntry: join(stubDir, "main.mjs"),
      home: join(base, "data"),
      tenantId: "local",
      projectId: "demo",
    });
    expect(["installed", "updated", "current"]).toContain(status.status);
    // A pre-commit hook that leaves a mark, as a product's own hook would.
    const hooks = join(repo, ".git", "hooks");
    writeFileSync(
      join(hooks, "pre-commit"),
      `#!/bin/sh\necho pre-commit >> "${join(base, "pre-commit.log").replaceAll("\\", "/")}"\nexit 0\n`,
      { mode: 0o755 },
    );

    const ws = await workspace();
    const own = commit(ws.path, { "src/a.txt": "mine\n" }, "feat: mine");
    const tip = commit(repo, { "src/a.txt": "theirs\n" }, "feat: theirs");
    expect(await host.mergeDefaultInto(ws, { targetSha: tip, commit: false })).toMatchObject({
      status: "conflicts",
    });
    writeIn(ws.path, "src/a.txt", "mine\ntheirs\n");
    const env = { ...process.env, ...BUILDER_ENV };
    expect(spawnSync("git", ["add", "src/a.txt"], { cwd: ws.path, env }).status).toBe(0);
    const done = spawnSync("git", ["commit", "-m", "fix(T-0001): integrate main"], {
      cwd: ws.path,
      env,
      encoding: "utf8",
    });
    expect(done.status, done.stderr).toBe(0);
    expect(parents(ws.path)).toEqual([own, tip]);
    const calls = join(stubDir, "calls.jsonl");
    const hookCalls = existsSync(calls) ? readFileSync(calls, "utf8") : "";
    expect(hookCalls).not.toContain("pre-merge-commit");
    expect(read(join(base, "pre-commit.log"))).toContain("pre-commit");

    // The hook is live: a true merge with hooks on calls it, and the stub refuses it.
    const tip2 = commit(repo, { "src/z.txt": "z\n" }, "feat: z");
    const merge = spawnSync("git", ["merge", "--no-ff", "--no-edit", tip2], {
      cwd: ws.path,
      env,
      encoding: "utf8",
    });
    expect(merge.status).not.toBe(0);
    expect(readFileSync(calls, "utf8")).toContain("pre-merge-commit");
  });
});

describe("ProjectHost.defaultBranchMoves (TG5)", () => {
  it("lists first-parent commits with committer emails, and forward false after a reset", async () => {
    const start = sh(repo, "rev-parse", "main");
    const ws = await workspace();
    const own = commit(ws.path, { "src/task.ts": "t\n" }, "feat: task");
    const merged = await host.merge(project, {
      branch: BRANCH,
      expectedHeadSha: own,
      message: "Merge T-0001: Task",
    });
    expect(merged.status).toBe("merged");
    const op = commit(repo, { "docs/op.md": "op\n" }, "docs: by the Operator");
    writeIn(repo, "src/b.ts", "b\n");
    sh(repo, "add", "-A");
    execFileSync(
      "git",
      ["-c", `core.hooksPath=${join(base, "no-hooks")}`, "commit", "-q", "-m", "x"],
      {
        cwd: repo,
        env: { ...process.env, ...BUILDER_ENV },
      },
    );
    const builderSha = sh(repo, "rev-parse", "HEAD");

    const moves = await host.defaultBranchMoves(project, { from: start, to: builderSha });
    expect(moves.forward).toBe(true);
    expect(moves.commits).toEqual([
      {
        sha: (merged as { mergeSha: string }).mergeSha,
        committerEmail: "factory@apptoria.local",
        subject: "Merge T-0001: Task",
        parents: [start, own],
      },
      {
        sha: op,
        committerEmail: "test@example.com",
        subject: "docs: by the Operator",
        parents: [(merged as { mergeSha: string }).mergeSha],
      },
      { sha: builderSha, committerEmail: "builder@apptoria.invalid", subject: "x", parents: [op] },
    ]);
    // The task's own commit is not on the first-parent chain.
    expect(moves.commits.map((c) => c.sha)).not.toContain(own);

    sh(repo, "reset", "-q", "--hard", op);
    const back = await host.defaultBranchMoves(project, { from: builderSha, to: op });
    expect(back.forward).toBe(false);
  });
});

describe("ProjectHost.unionMerge (TG6)", () => {
  it("unions additions at different places and at the same place, identical lines once", async () => {
    const b = "a\nb\nc\n";
    expect(await host.unionMerge({ base: b, ours: "a\nX\nb\nc\n", theirs: "a\nb\nc\nY\n" })).toBe(
      "a\nX\nb\nc\nY\n",
    );
    expect(await host.unionMerge({ base: b, ours: "a\nb\nX\nc\n", theirs: "a\nb\nY\nc\n" })).toBe(
      "a\nb\nX\nY\nc\n",
    );
    expect(await host.unionMerge({ base: b, ours: "a\nb\nS\nc\n", theirs: "a\nb\nS\nc\n" })).toBe(
      "a\nb\nS\nc\n",
    );
    expect(await host.unionMerge({ base: "", ours: "x\n", theirs: "y\n" })).toBe("x\ny\n");
  });

  it("takes CRLF input, also mixed with LF, and keeps the line endings of theirs", async () => {
    const crlf = (t: string) => t.replace(/\n/g, "\r\n");
    expect(
      await host.unionMerge({
        base: crlf("a\nb\n"),
        ours: crlf("a\nX\nb\n"),
        theirs: crlf("a\nb\nY\n"),
      }),
    ).toBe(crlf("a\nX\nb\nY\n"));
    expect(
      await host.unionMerge({ base: "a\nb\n", ours: "a\nX\nb\n", theirs: crlf("a\nb\nY\n") }),
    ).toBe(crlf("a\nX\nb\nY\n"));
    expect(
      await host.unionMerge({ base: crlf("a\nb\n"), ours: crlf("a\nX\nb\n"), theirs: "a\nb\nY\n" }),
    ).toBe("a\nX\nb\nY\n");
    // The temporary files are gone.
    const tmp = join(base, "home", "tmp");
    const left = existsSync(tmp) ? readdirSync(tmp).filter((n) => n.startsWith("u-")) : [];
    expect(left).toEqual([]);
  });
});

const npmAvailable =
  spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["--version"], {
    shell: process.platform === "win32",
  }).status === 0;

it.skipIf(!process.env.CI)("has npm in CI, so TG7 never skips", () => {
  expect(npmAvailable).toBe(true);
});

describe.skipIf(!npmAvailable)("the lockfile regeneration with real npm, offline (TG7)", () => {
  it("rewrites package-lock.json for file: dependencies and leaves package.json as it is", {
    timeout: 180_000,
  }, async () => {
    const dir = join(base, "product");
    const pkg = (deps?: Record<string, string>) =>
      `${JSON.stringify({ name: "shop", version: "1.0.0", private: true, ...(deps ? { dependencies: deps } : {}) }, null, 2)}\n`;
    writeIn(dir, "package.json", pkg());
    writeIn(
      dir,
      "package-lock.json",
      `${JSON.stringify(
        {
          name: "shop",
          version: "1.0.0",
          lockfileVersion: 3,
          requires: true,
          packages: { "": { name: "shop", version: "1.0.0" } },
        },
        null,
        2,
      )}\n`,
    );
    for (const name of ["left", "right"]) {
      writeIn(
        dir,
        `vendor/${name}/package.json`,
        `{"name":"${name}","version":"1.0.0","main":"index.js"}\n`,
      );
      writeIn(dir, `vendor/${name}/index.js`, `module.exports = "${name}";\n`);
    }
    const combined = pkg({ left: "file:./vendor/left", right: "file:./vendor/right" });
    writeFileSync(join(dir, "package.json"), combined);

    const result = await new LocalCommandRunner().run({
      cwd: dir,
      command: lockfileCommands("npm"),
      timeoutMs: 150_000,
      env: {
        CI: "1",
        npm_config_offline: "true",
        npm_config_audit: "false",
        npm_config_fund: "false",
        npm_config_update_notifier: "false",
      },
    });
    expect(result.exitCode, result.output).toBe(0);
    const lock = JSON.parse(readFileSync(join(dir, "package-lock.json"), "utf8"));
    expect(Object.keys(lock.packages)).toEqual(
      expect.arrayContaining(["node_modules/left", "node_modules/right"]),
    );
    expect(lock.packages[""].dependencies).toEqual({
      left: "file:./vendor/left",
      right: "file:./vendor/right",
    });
    expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(combined);
    expect(existsSync(join(dir, "node_modules", "left", "index.js"))).toBe(true);
  });
});
