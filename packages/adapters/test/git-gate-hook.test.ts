import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Project } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type GateHookOptions,
  hookPath,
  installGateHooks,
  planGateHooks,
  removeGateHooks,
  renderGateHook,
} from "../src/git/gate-hook.js";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

/**
 * The merge hooks in a real repository (milestone 4 design 13, G6 to G8), on Linux and Windows.
 * A stub stands in for the factory CLI: it records its arguments, `APPTORIA_HOME`, and the
 * `GITHEAD_*` variable names, and exits with the code in `exit-code.txt` (default 0).
 */

const STUB = `import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
const dir = dirname(fileURLToPath(import.meta.url));
const heads = Object.keys(process.env).filter((k) => k.toUpperCase().startsWith("GITHEAD_"));
appendFileSync(
  join(dir, "calls.jsonl"),
  JSON.stringify({ argv: process.argv.slice(2), heads, home: process.env.APPTORIA_HOME ?? null }) + "\\n",
);
const codeFile = join(dir, "exit-code.txt");
process.exit(existsSync(codeFile) ? Number(readFileSync(codeFile, "utf8").trim()) : 0);
`;

type Call = { argv: string[]; heads: string[]; home: string | null };

let base: string;
let repo: string;
let stubDir: string;
let options: GateHookOptions;

beforeEach(() => {
  // Spaces in every path: the factory folder, the data folder, and the product.
  base = tempBase("apptoria gate hook ");
  repo = makeRepo(base, "demo app");
  stubDir = join(base, "fac tory", "dist");
  mkdirSync(stubDir, { recursive: true });
  writeFileSync(join(stubDir, "main.mjs"), STUB);
  options = {
    nodePath: process.execPath,
    cliEntry: join(stubDir, "main.mjs"),
    home: join(base, "data home"),
    tenantId: "local",
    projectId: "demo",
    prefix: "corepack pnpm factory",
  };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

const hooksDir = () => join(repo, ".git", "hooks");

function exitWith(code: number): void {
  writeFileSync(join(stubDir, "exit-code.txt"), String(code));
}

function calls(): Call[] {
  const file = join(stubDir, "calls.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Call);
}

function clearCalls(): void {
  const file = join(stubDir, "calls.jsonl");
  if (existsSync(file)) unlinkSync(file);
}

const hookOf = (c: Call) => c.argv[c.argv.indexOf("--hook") + 1];

/** Plain git with the product's hooks on, as the Operator runs it. */
function gitRun(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

/** A commit made with hooks off, so only the merge under test runs a hook. */
function commit(cwd: string, rel: string, text: string, message: string): string {
  writeIn(cwd, rel, text);
  sh(cwd, "add", "-A");
  sh(cwd, "-c", `core.hooksPath=${join(base, "no-hooks")}`, "commit", "-q", "-m", message);
  return sh(cwd, "rev-parse", "HEAD");
}

/** A task branch with one commit and a second commit on main, so a merge is a true merge. */
function divergedBranch(branch = "factory/T-0001-notes"): string {
  sh(repo, "branch", branch);
  sh(repo, "-c", `core.hooksPath=${join(base, "no-hooks")}`, "checkout", "-q", branch);
  const head = commit(repo, "src/notes.ts", "export const notes = [];\n", "feat: notes");
  sh(repo, "-c", `core.hooksPath=${join(base, "no-hooks")}`, "checkout", "-q", "main");
  commit(repo, "docs/main.md", "main moved\n", "docs: main");
  return head;
}

describe("merge hooks in a real repository (G6)", { timeout: 60_000 }, () => {
  it("installs two executable LF scripts with the marker, and a second install is current", async () => {
    expect(await installGateHooks(repo, options)).toEqual({
      status: "installed",
      hooksDir: hooksDir(),
    });
    for (const name of ["pre-merge-commit", "post-merge"] as const) {
      const file = join(hooksDir(), name);
      const text = readFileSync(file, "utf8");
      expect(text).toBe(renderGateHook(name, options));
      expect(text.startsWith("#!/bin/sh\n# apptoria-risk-gate v1 ")).toBe(true);
      expect(text).not.toContain("\r");
      expect(text.charCodeAt(0)).not.toBe(0xfeff);
      expect(text).toContain(`'${hookPath(process.execPath)}'`);
      expect(text).not.toContain("\\");
      if (process.platform !== "win32") expect(statSync(file).mode & 0o111).toBe(0o111);
    }
    expect(await installGateHooks(repo, options)).toEqual({
      status: "current",
      hooksDir: hooksDir(),
    });
  });

  it("refuses a true merge on exit 2, allows it on exit 0, and passes GITHEAD_*", async () => {
    await installGateHooks(repo, options);
    const head = divergedBranch();
    const mainTip = sh(repo, "rev-parse", "main");

    exitWith(2);
    const refused = gitRun(repo, "merge", "--no-edit", "factory/T-0001-notes");
    expect(refused.status).not.toBe(0);
    expect(sh(repo, "rev-parse", "main")).toBe(mainTip);
    const [pre] = calls();
    expect(pre && hookOf(pre)).toBe("pre-merge-commit");
    expect(pre?.argv).toEqual([
      "gate",
      "--hook",
      "pre-merge-commit",
      "--tenant",
      "local",
      "--project",
      "demo",
      "--prefix",
      "corepack pnpm factory",
    ]);
    expect(pre?.home).toBe(hookPath(options.home));
    expect(pre?.heads.map((h) => h.toLowerCase())).toContain(`githead_${head}`);
    gitRun(repo, "merge", "--abort");

    clearCalls();
    exitWith(0);
    const allowed = gitRun(repo, "merge", "--no-edit", "factory/T-0001-notes");
    expect(allowed.status).toBe(0);
    expect(sh(repo, "merge-base", "--is-ancestor", head, "main")).toBe("");
    const seen = calls();
    expect(seen.map(hookOf)).toEqual(["pre-merge-commit", "post-merge"]);
    expect(seen[1]?.argv.slice(-2)).toEqual(["--squash", "0"]);
  });

  it("an exit other than 0 or 2 refuses with the could-not-run text; --no-verify merges", async () => {
    await installGateHooks(repo, options);
    const head = divergedBranch();
    exitWith(5);
    const refused = gitRun(repo, "merge", "--no-edit", "factory/T-0001-notes");
    expect(refused.status).not.toBe(0);
    expect(refused.stderr).toContain("the check could not run (exit 5)");
    expect(refused.stderr).toContain("git merge --no-verify");
    gitRun(repo, "merge", "--abort");

    clearCalls();
    exitWith(2);
    const forced = gitRun(repo, "merge", "--no-verify", "--no-edit", "factory/T-0001-notes");
    expect(forced.status).toBe(0);
    expect(sh(repo, "merge-base", "--is-ancestor", head, "main")).toBe("");
    // post-merge still runs, and it never fails the merge.
    expect(calls().map(hookOf)).toEqual(["post-merge"]);
  });

  it("a fast-forward runs only post-merge", async () => {
    await installGateHooks(repo, options);
    sh(repo, "branch", "factory/T-0002-copy");
    sh(
      repo,
      "-c",
      `core.hooksPath=${join(base, "no-hooks")}`,
      "checkout",
      "-q",
      "factory/T-0002-copy",
    );
    const head = commit(repo, "src/copy.ts", "export const copy = 1;\n", "feat: copy");
    sh(repo, "-c", `core.hooksPath=${join(base, "no-hooks")}`, "checkout", "-q", "main");
    exitWith(2);
    const merged = gitRun(repo, "merge", "--ff-only", "factory/T-0002-copy");
    expect(merged.status).toBe(0);
    expect(sh(repo, "rev-parse", "main")).toBe(head);
    expect(calls().map(hookOf)).toEqual(["post-merge"]);
  });

  it("a merge in a linked worktree runs the hook", async () => {
    await installGateHooks(repo, options);
    divergedBranch();
    const wt = join(base, "linked tree");
    sh(
      repo,
      "-c",
      `core.hooksPath=${join(base, "no-hooks")}`,
      "worktree",
      "add",
      "-q",
      wt,
      "-b",
      "side",
      "main",
    );
    exitWith(2);
    const refused = gitRun(wt, "merge", "--no-edit", "factory/T-0001-notes");
    expect(refused.status).not.toBe(0);
    expect(calls().map(hookOf)).toEqual(["pre-merge-commit"]);
    gitRun(wt, "merge", "--abort");
  });

  it("a missing factory entry allows the merge with a warning", async () => {
    await installGateHooks(repo, { ...options, cliEntry: join(base, "gone", "main.mjs") });
    const head = divergedBranch();
    const merged = gitRun(repo, "merge", "--no-edit", "factory/T-0001-notes");
    expect(merged.status).toBe(0);
    expect(merged.stderr).toContain("ApptorIA risk gate: the factory was not found at");
    expect(merged.stderr).toContain("This merge was not checked.");
    expect(sh(repo, "merge-base", "--is-ancestor", head, "main")).toBe("");
    expect(calls()).toEqual([]);
  });
});

describe("hook installer statuses (G7)", () => {
  it("updated when the entry path changes", async () => {
    await installGateHooks(repo, options);
    const moved = { ...options, cliEntry: join(base, "moved", "main.mjs") };
    expect((await planGateHooks(repo, moved)).state).toBe("outdated");
    expect((await installGateHooks(repo, moved)).status).toBe("updated");
    expect(readFileSync(join(hooksDir(), "post-merge"), "utf8")).toBe(
      renderGateHook("post-merge", moved),
    );
  });

  it("foreign_hook leaves the product's file byte-identical and writes nothing", async () => {
    mkdirSync(hooksDir(), { recursive: true });
    const own = "#!/bin/sh\r\necho mine\r\n";
    writeFileSync(join(hooksDir(), "pre-merge-commit"), own);
    const status = await installGateHooks(repo, options);
    expect(status).toMatchObject({ status: "foreign_hook", hooksDir: hooksDir() });
    expect(status.detail).toContain("pre-merge-commit");
    expect(readFileSync(join(hooksDir(), "pre-merge-commit"), "utf8")).toBe(own);
    expect(existsSync(join(hooksDir(), "post-merge"))).toBe(false);
  });

  it("foreign_hooks_path when the product sets core.hooksPath", async () => {
    sh(repo, "config", "core.hooksPath", ".husky");
    const status = await installGateHooks(repo, options);
    expect(status).toMatchObject({ status: "foreign_hooks_path" });
    expect(status.detail).toContain(".husky");
    expect(existsSync(join(hooksDir(), "pre-merge-commit"))).toBe(false);
  });

  it("unsupported for a path with a single quote", async () => {
    const status = await installGateHooks(repo, {
      ...options,
      cliEntry: join(base, "o'brien", "main.mjs"),
    });
    expect(status).toMatchObject({ status: "unsupported" });
    expect(status.detail).toContain("single quote");
    expect(existsSync(join(hooksDir(), "pre-merge-commit"))).toBe(false);
  });

  it("remove deletes only the files with the marker", async () => {
    await installGateHooks(repo, options);
    writeFileSync(join(hooksDir(), "post-merge"), "#!/bin/sh\necho mine\n");
    expect(await removeGateHooks(repo)).toEqual({
      hooksDir: hooksDir(),
      removed: ["pre-merge-commit"],
      kept: ["post-merge"],
    });
    expect(existsSync(join(hooksDir(), "pre-merge-commit"))).toBe(false);
    expect(readFileSync(join(hooksDir(), "post-merge"), "utf8")).toBe("#!/bin/sh\necho mine\n");
  });

  it("ensureMergeGate is disabled without hook settings or with enabled false", async () => {
    const project: Project = {
      tenantId: "local",
      projectId: "demo",
      location: repo,
      createdAt: "2026-12-06T00:00:00.000Z",
    };
    const worktreesDir = join(base, "data home", "worktrees");
    expect(await new LocalGitProjectHost({ worktreesDir }).ensureMergeGate(project)).toEqual({
      status: "disabled",
    });
    const off = new LocalGitProjectHost({ worktreesDir, gateHook: { ...options, enabled: false } });
    expect(await off.ensureMergeGate(project)).toEqual({ status: "disabled" });
    expect(existsSync(join(hooksDir(), "pre-merge-commit"))).toBe(false);
  });
});

describe("factory-run git with the gate hooks installed (G8)", () => {
  it("ensureWorkspace and merge never run the hooks", async () => {
    const project: Project = {
      tenantId: "local",
      projectId: "demo",
      location: repo,
      createdAt: "2026-12-06T00:00:00.000Z",
    };
    const host = new LocalGitProjectHost({
      worktreesDir: join(base, "data home", "worktrees"),
      gateHook: { ...options, enabled: true },
    });
    expect(await host.ensureMergeGate(project)).toMatchObject({ status: "installed" });
    expect(await host.ensureMergeGate(project)).toMatchObject({ status: "current" });
    exitWith(2);
    const ws = await host.ensureWorkspace(project, {
      taskId: "T-0001",
      branch: "factory/T-0001-notes",
    });
    const head = commit(ws.path, "src/notes.ts", "export const notes = [];\n", "feat: notes");
    commit(repo, "docs/main.md", "main moved\n", "docs: main");
    const result = await host.merge(project, {
      branch: "factory/T-0001-notes",
      expectedHeadSha: head,
      message: "Merge T-0001: Notes",
    });
    expect(result.status).toBe("merged");
    expect(calls()).toEqual([]);
  });
});
