import type { CommandRunner, Project, Workspace } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { LocalGitProjectHost } from "../../adapters/src/index.js";
import { discoverVerification, NO_TEST_COMMAND, runChecks } from "../src/index.js";
import { git, makeProductRepo, removeTemp, tempDir, writeIn } from "./helpers.js";

const pkg = (scripts: Record<string, string>, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ name: "p", private: true, scripts, ...extra }, null, 2)}\n`;

describe("verification discovery (design 7.4)", { timeout: 60_000 }, () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) removeTemp(d);
  });

  async function setup(
    files: Record<string, string>,
    headFiles?: Record<string, string>,
    nodeModules = false,
  ) {
    const base = tempDir("apptoria-discover-");
    dirs.push(base);
    const repo = makeProductRepo(base, files);
    const host = new LocalGitProjectHost({ worktreesDir: `${base}/worktrees` });
    const project: Project = { tenantId: "local", projectId: "p", location: repo, createdAt: "" };
    const workspace: Workspace = await host.ensureWorkspace(project, {
      taskId: "T-0001",
      branch: "factory/T-0001-x",
    });
    if (headFiles) {
      for (const [rel, text] of Object.entries(headFiles)) writeIn(workspace.path, rel, text);
      git(workspace.path, "add", "-A");
      git(workspace.path, "commit", "-m", "feat: head change");
    }
    return discoverVerification({ host, project, workspace, pathExists: () => nodeModules });
  }

  it("uses package.json scripts through npm when there is no lockfile", async () => {
    const plan = await setup({});
    expect(plan).toMatchObject({
      lint: "npm run lint",
      test: "npm run test",
      resolvedFrom: "base",
      packageManager: "npm",
    });
    expect(plan.types).toBeUndefined();
    expect(plan.install).toBeUndefined();
  });

  it("lets brain/factory.json win, with its allowlist extension", async () => {
    const plan = await setup({
      "brain/factory.json": JSON.stringify({
        verify: { test: "node --test", lint: "node scripts/lint.mjs --strict" },
        commands: { allow: ["python"] },
      }),
    });
    expect(plan.test).toBe("node --test");
    expect(plan.lint).toBe("node scripts/lint.mjs --strict");
    expect(plan.resolvedFrom).toBe("brain");
    expect(plan.extraAllow).toEqual(["python"]);
  });

  it.each([
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
  ])("picks the package manager from %s", async (lockfile, pm) => {
    const plan = await setup({ [lockfile]: "" });
    expect(plan.packageManager).toBe(pm);
    expect(plan.test).toBe(`${pm} run test`);
  });

  it("ignores the npm default test stub and then fails the test check", async () => {
    const plan = await setup({
      "package.json": pkg({ test: 'echo "Error: no test specified" && exit 1' }),
    });
    expect(plan.test).toBeUndefined();
    const commands: CommandRunner = {
      run: async () => ({ exitCode: 0, output: "", durationMs: 1, timedOut: false }),
    };
    const run = await runChecks({ commands, cwd: ".", plan });
    const test = run.checks.find((c) => c.name === "test");
    expect(test).toMatchObject({ status: "failed", reason: NO_TEST_COMMAND });
    expect(run.checks.find((c) => c.name === "lint")?.status).toBe("skipped");
  });

  it("keeps the base commit script when the task branch tampers with it", async () => {
    const plan = await setup(
      { "package.json": pkg({ test: "node --test", lint: "node scripts/lint.mjs" }) },
      { "package.json": pkg({ test: "exit 0", lint: "node scripts/lint.mjs" }) },
    );
    expect(plan.test).toBe("node --test");
    expect(plan.sources.test).toBe("base");
    expect(plan.lint).toBe("npm run lint");
  });

  it("takes a script added on the task branch from HEAD and flags it", async () => {
    const plan = await setup(
      { "package.json": pkg({ test: "node --test" }) },
      { "package.json": pkg({ test: "node --test", typecheck: "node scripts/types.mjs" }) },
    );
    expect(plan.types).toBe("npm run typecheck");
    expect(plan.sources.types).toBe("head");
    expect(plan.resolvedFrom).toBe("head");
  });

  it("falls back to tsc when typescript and tsconfig.json exist", async () => {
    const plan = await setup({
      "package.json": pkg({ test: "node --test" }, { devDependencies: { typescript: "5.0.0" } }),
      "tsconfig.json": "{}",
      "package-lock.json": "{}",
    });
    expect(plan.types).toBe("npx --no-install tsc --noEmit");
    expect(plan.sources.types).toBe("default");
    expect(plan.install).toBe("npm ci");
  });

  it("installs only when dependencies are declared and node_modules is missing", async () => {
    const files = {
      "package.json": pkg({ test: "node --test" }, { dependencies: { leftpad: "1.0.0" } }),
      "pnpm-lock.yaml": "",
    };
    expect((await setup(files)).install).toBe("pnpm install --frozen-lockfile");
    expect((await setup(files, undefined, true)).install).toBeUndefined();
  });

  it("finds nothing in a repository without package.json", async () => {
    const plan = await setup({ "package.json": "" });
    expect(plan.test).toBeUndefined();
    expect(plan.problems.length).toBeGreaterThan(0);
  });
});
