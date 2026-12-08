import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteProjectRegistry } from "@apptoria/adapters";
import { loadRuntimeEnv, ProjectVerifyConfigSchema, parseDecision } from "@apptoria/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

/** `apptoria new` in process (milestone 5 design 9.3). */

const MACHINES = [
  "normalizer",
  "supervisor",
  "builder",
  "previewNote",
  "securityReviewer",
  "uxReviewer",
  "uiReviewer",
  "codeReviewer",
  "approver",
  "riskClassifier",
  "brainWriter",
];

const CONFIG = {
  machines: Object.fromEntries(
    MACHINES.map((m) => [m, { provider: "anthropic", model: "claude-opus-5-5", maxBudgetUsd: 1 }]),
  ),
  limits: {
    taskBudgetUsd: 10,
    maxConcurrentTasks: 3,
    maxCiAttempts: 3,
    maxApprovalRounds: 3,
    maxTaskDurationMinutes: 300,
    answerReminderDays: 7,
    answerBlockDays: 14,
  },
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Text of a blob at HEAD, so line endings are as committed on every platform. */
function committed(repo: string, path: string): string {
  return git(repo, "show", `HEAD:${path}`);
}

describe("apptoria new (in process)", { timeout: 120_000 }, () => {
  let base: string;
  let factoryRoot: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-new-"));
    // A factory clone of its own: a git repo that ignores its data folder.
    factoryRoot = join(base, "factory");
    mkdirSync(factoryRoot, { recursive: true });
    git(factoryRoot, "init", "-q", "-b", "main");
    writeFileSync(join(factoryRoot, ".gitignore"), ".apptoria/\n");
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(CONFIG)};\n`);
    env = {
      APPTORIA_HOME: join(factoryRoot, ".apptoria"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_OPERATOR: "Operator One",
      npm_lifecycle_event: "apptoria",
      COREPACK_ROOT: "/corepack",
    };
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  function io() {
    const out: string[] = [];
    const err: string[] = [];
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env,
      homeDir: base,
      factoryRoot,
      isTTY: false,
      cwd: base,
    };
    return { io: value, text: () => out.join("\n"), errText: () => err.join("\n") };
  }

  async function registered(projectId: string) {
    const runtime = loadRuntimeEnv(env, base, factoryRoot);
    const registry = new SqliteProjectRegistry({ path: runtime.dbPath });
    try {
      return await registry.get({ tenantId: runtime.tenantId, projectId });
    } finally {
      await registry.close();
    }
  }

  it("lists the stack profiles", async () => {
    const c = io();
    expect(await run(["new", "--list-stacks"], c.io)).toBe(0);
    expect(c.text()).toMatch(/^web\s+Web app: Next\.js/);
  });

  it("creates the repo in the data folder with one commit, the template brain, the registration, and the hooks", async () => {
    const c = io();
    expect(await run(["new", "notes-app", "--name", "Notes", "--lang", "es"], c.io)).toBe(0);
    const repo = join(factoryRoot, ".apptoria", "projects", "notes-app");
    const text = c.text();
    expect(text).not.toContain("outside the factory folder");
    expect(text).toContain(`Created notes-app at ${repo}`);
    expect(text).toContain("Stack: web (Web app); profile brain/stacks/web.md");
    expect(text).toContain(
      `corepack pnpm apptoria task "a home page that lists the main things a user keeps, with tests" --repo "${repo}" --kind new_project`,
    );
    expect(git(repo, "log", "--format=%s|%an")).toBe("Start Notes|ApptorIA Factory");
    expect(git(repo, "status", "--porcelain")).toBe("");
    expect(git(repo, "branch", "--show-current")).toBe("main");
    const tracked = git(repo, "ls-files").split("\n").sort();
    expect(tracked).toEqual(
      [
        ".gitignore",
        "README.md",
        "brain/README.md",
        "brain/architecture.md",
        "brain/conventions.md",
        "brain/decisions/0001-stack.md",
        "brain/factory.json",
        "brain/glossary.md",
        "brain/product.md",
        "brain/security.md",
        "brain/ui.md",
      ].sort(),
    );
    expect(committed(repo, "README.md")).toContain("# Notes");
    expect(committed(repo, "brain/product.md")).toContain("The app's interface language is `es`.");
    const decision = committed(repo, "brain/decisions/0001-stack.md");
    expect(parseDecision(decision, "project", "brain/decisions/0001-stack.md")).toMatchObject({
      id: "0001",
      status: "accepted",
    });
    expect(decision).toContain("Operator One created notes-app");
    expect(decision).not.toContain("{{");
    expect(
      ProjectVerifyConfigSchema.safeParse(JSON.parse(committed(repo, "brain/factory.json")))
        .success,
    ).toBe(true);
    expect(committed(repo, ".gitignore").split("\n")).toContain("node_modules");
    expect(await registered("notes-app")).toMatchObject({ projectId: "notes-app", location: repo });
    expect(text).toMatch(/Merge hooks: (installed|current)/);
    expect(existsSync(join(repo, ".git", "hooks", "pre-merge-commit"))).toBe(true);
    // The factory clone does not see the product as a change.
    expect(git(factoryRoot, "status", "--porcelain")).toBe("?? .gitignore");
  });

  it("puts the repo elsewhere with --dir and says it is outside the factory folder", async () => {
    const target = join(base, "testing-ground", "learn-app");
    const c = io();
    const code = await run(["new", "learn-app", "--dir", target], c.io);
    expect(c.errText()).toBe("");
    expect(code).toBe(0);
    expect(c.text()).toContain(`Note: ${target} is outside the factory folder`);
    expect(git(target, "log", "--format=%s")).toBe("Start learn-app");
    expect(committed(target, "brain/product.md")).toContain("`en`");
  });

  it("refuses an existing project, a non-empty target, a nested repo, and an unknown profile", async () => {
    let c = io();
    expect(await run(["new", "notes-app"], c.io)).toBe(1);
    expect(c.errText()).toContain("Project notes-app is already registered");

    const full = join(base, "full");
    mkdirSync(full, { recursive: true });
    writeFileSync(join(full, "x.txt"), "x");
    c = io();
    expect(await run(["new", "full-app", "--dir", full], c.io)).toBe(1);
    expect(c.errText()).toContain("is not empty");
    expect(await registered("full-app")).toBeUndefined();

    const nested = join(factoryRoot, "products", "nested-app");
    c = io();
    expect(await run(["new", "nested-app", "--dir", nested], c.io)).toBe(1);
    expect(c.errText()).toContain("is inside the git repository at");
    expect(existsSync(nested)).toBe(false);

    c = io();
    expect(await run(["new", "other-app", "--stack", "mobile"], c.io)).toBe(1);
    expect(c.errText()).toContain("Unknown stack profile: mobile. Known: web.");
    expect(existsSync(join(factoryRoot, ".apptoria", "projects", "other-app"))).toBe(false);

    c = io();
    expect(await run(["new", "bad id"], c.io)).toBe(1);
    expect(c.errText()).toContain("Invalid project id");
  });

  it("uses an empty folder that exists", async () => {
    const empty = join(base, "empty-app");
    mkdirSync(empty, { recursive: true });
    const c = io();
    expect(await run(["new", "empty-app", "--dir", empty], c.io)).toBe(0);
    expect(readFileSync(join(empty, "brain", "glossary.md"), "utf8")).toContain("## Terms");
  });
});
