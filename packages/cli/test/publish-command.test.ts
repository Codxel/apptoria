import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { SqliteProjectRegistry } from "@apptoria/adapters";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "Test");
  git(dir, "config", "user.email", "test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
  writeFileSync(join(dir, "README.md"), "# Demo\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "chore: init");
  return dir;
}

let base: string;
let home: string;
let repo: string;
let bare: string;

beforeEach(async () => {
  base = mkdtempSync(join(tmpdir(), "apptoria-cli-publish-"));
  home = join(base, "home");
  repo = makeRepo(join(base, "demo-app"));
  bare = join(base, "remote.git");
  git(base, "init", "--bare", "-q", "-b", "main", bare);
  const registry = new SqliteProjectRegistry({ path: join(home, "factory.db") });
  await registry.upsert({ tenantId: "local", projectId: "demo-app", location: repo });
  await registry.close();
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

function io(
  options: {
    tty?: boolean;
    input?: string;
    env?: Record<string, string>;
    factoryRoot?: string;
  } = {},
) {
  const out: string[] = [];
  const err: string[] = [];
  const stdin = new PassThrough();
  stdin.end(options.input ?? "");
  const value: Io = {
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: { APPTORIA_HOME: home, ...options.env },
    homeDir: base,
    factoryRoot: options.factoryRoot ?? join(base, "factory"),
    stdin,
    isTTY: options.tty ?? false,
    stdout: new PassThrough(),
  };
  return { out, err, io: value, text: () => [...out, ...err].join("\n") };
}

const remoteMain = () => {
  try {
    return git(bare, "rev-parse", "--verify", "--quiet", "refs/heads/main");
  } catch {
    return undefined;
  }
};

describe("factory publish", () => {
  it("no remote: exit 1 with the command to add one, and nothing changes", async () => {
    const c = io();
    expect(await run(["publish", "demo-app"], c.io)).toBe(1);
    expect(c.text()).toContain(
      "Product demo-app has no remote named origin. Create an empty repository",
    );
    expect(c.text()).toContain(
      "factory publish demo-app --url https://github.com/<owner>/<repo>.git",
    );
    const unknown = io();
    expect(await run(["publish", "nope"], unknown.io)).toBe(1);
    expect(unknown.text()).toContain("Product nope is not registered");
  });

  it("--url with --dry-run shows the plan, pushes nothing, and adds no remote", async () => {
    const c = io();
    expect(await run(["publish", "demo-app", "--url", bare, "--dry-run"], c.io)).toBe(0);
    expect(c.text()).toContain(`Remote origin: ${bare} (will be added)`);
    expect(c.text()).toContain("main: new on the remote, 1 commit(s)");
    expect(c.text()).toContain("Dry run (nothing was pushed):");
    expect(c.text()).toContain("main: would be pushed");
    expect(remoteMain()).toBeUndefined();
    expect(git(repo, "remote")).toBe("");
  });

  it("needs --yes without a terminal; asks on a terminal; pushes with --yes and records it", async () => {
    const noTty = io();
    expect(await run(["publish", "demo-app", "--url", bare], noTty.io)).toBe(1);
    expect(noTty.text()).toContain("Nothing was pushed. Without a terminal, add --yes");
    expect(git(repo, "remote")).toBe("");

    const declined = io({ tty: true, input: "n\n" });
    expect(await run(["publish", "demo-app", "--url", bare], declined.io)).toBe(0);
    expect(declined.text()).toContain("Push? [y/N]");
    expect(declined.text()).toContain("Nothing was pushed.");
    expect(remoteMain()).toBeUndefined();

    const accepted = io({ tty: true, input: "y\n" });
    expect(await run(["publish", "demo-app", "--url", bare], accepted.io)).toBe(0);
    expect(accepted.text()).toContain("Added the remote origin.");
    expect(accepted.text()).toContain("main: pushed");
    expect(remoteMain()).toBe(git(repo, "rev-parse", "main"));
    expect(git(repo, "remote", "get-url", "origin")).toBe(bare);

    const again = io();
    expect(await run(["publish", "demo-app", "--yes"], again.io)).toBe(0);
    expect(again.text()).toContain("main: up to date");
    expect(again.text()).toContain("main: already up to date");

    const projects = io();
    expect(await run(["projects"], projects.io)).toBe(0);
    expect(projects.text()).toContain(`demo-app  ${repo}`);
    expect(projects.text()).toContain(`Remote origin: ${bare}`);
    expect(projects.text()).toMatch(
      /Last publication: \d{4}-\d\d-\d\d \d\d:\d\d main up to date \(origin\)/,
    );
    const json = io();
    expect(await run(["projects", "--json"], json.io)).toBe(0);
    const parsed = JSON.parse(json.out.join("\n")) as {
      projectId: string;
      lastPublication: { result: string };
    }[];
    expect(parsed[0]).toMatchObject({
      projectId: "demo-app",
      lastPublication: { result: "up_to_date" },
    });
  });

  it("only the default branch unless --branch or --tags name more", async () => {
    git(repo, "remote", "add", "origin", bare);
    git(repo, "branch", "factory/T-0001-x");
    git(repo, "tag", "v1");
    const c = io();
    expect(await run(["publish", "demo-app", "--yes"], c.io)).toBe(0);
    expect(git(bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");
    const more = io();
    expect(
      await run(
        ["publish", "demo-app", "--yes", "--branch", "factory/T-0001-x", "--tags"],
        more.io,
      ),
    ).toBe(0);
    expect(git(bare, "for-each-ref", "--format=%(refname)").split("\n").sort()).toEqual([
      "refs/heads/factory/T-0001-x",
      "refs/heads/main",
      "refs/tags/v1",
    ]);
    const missing = io();
    expect(await run(["publish", "demo-app", "--yes", "--branch", "nope"], missing.io)).toBe(1);
    expect(missing.text()).toContain("Branch nope does not exist");
  });

  it("a remote that has commits the local branch lacks: exit 2 with what to do", async () => {
    git(repo, "remote", "add", "origin", bare);
    expect(await run(["publish", "demo-app", "--yes"], io().io)).toBe(0);
    const other = join(base, "other");
    git(base, "clone", "-q", bare, other);
    git(other, "config", "user.name", "Other");
    git(other, "config", "user.email", "other@example.com");
    writeFileSync(join(other, "b.txt"), "b\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "theirs");
    git(other, "push", "-q", "origin", "main");
    writeFileSync(join(repo, "c.txt"), "c\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "ours");
    const c = io();
    expect(await run(["publish", "demo-app", "--yes"], c.io)).toBe(2);
    expect(c.text()).toContain("the remote has commits your local main lacks");
    expect(c.text()).toContain("main: refused by the remote");
    expect(c.text()).toContain("merge them by hand, then publish again");
    const registry = new SqliteProjectRegistry({ path: join(home, "factory.db") });
    try {
      const [last] = await registry.publications({ tenantId: "local", projectId: "demo-app" }, 1);
      expect(last?.result).toBe("rejected");
    } finally {
      await registry.close();
    }
  });

  it("preflight refusals: credentials in the URL, a secret file, factory data, the factory clone", async () => {
    const creds = io();
    expect(
      await run(
        [
          "publish",
          "demo-app",
          "--url",
          "https://x-access-token:ghp_secretvalue1@github.com/a/b.git",
        ],
        creds.io,
      ),
    ).toBe(1);
    expect(creds.text()).toContain("credentials");
    expect(creds.text()).not.toContain("ghp_secretvalue1");
    git(repo, "remote", "add", "origin", "https://user:hunter2pass@example.com/a/b.git");
    const existing = io();
    expect(await run(["publish", "demo-app", "--yes"], existing.io)).toBe(1);
    expect(existing.text()).toContain(
      "has credentials in its URL (https://***@example.com/a/b.git)",
    );
    expect(existing.text()).not.toContain("hunter2pass");
    git(repo, "remote", "set-url", "origin", bare);

    writeFileSync(join(repo, ".env"), "SECRET=1\n");
    mkdirSync(join(repo, ".apptoria"));
    writeFileSync(join(repo, ".apptoria", "factory.db"), "x");
    git(repo, "add", "-A", "-f");
    git(repo, "commit", "-q", "-m", "oops");
    const secret = io();
    expect(await run(["publish", "demo-app", "--yes"], secret.io)).toBe(1);
    expect(secret.text()).toContain(
      "Refusing to publish main: it contains factory data or secret files: .apptoria/factory.db, .env",
    );
    expect(remoteMain()).toBeUndefined();

    // The factory clone itself as a product.
    const clone = io({ factoryRoot: repo });
    expect(await run(["publish", "demo-app", "--yes"], clone.io)).toBe(1);
    expect(clone.text()).toContain("is the factory itself");
    // A product that holds the factory data folder.
    const inside = io({ env: { APPTORIA_HOME: home, APPTORIA_DB_PATH: join(home, "factory.db") } });
    const registry = new SqliteProjectRegistry({ path: join(home, "factory.db") });
    await registry.upsert({ tenantId: "local", projectId: "outer", location: base });
    await registry.close();
    git(base, "init", "-q", "-b", "main");
    expect(await run(["publish", "outer", "--yes"], inside.io)).toBe(1);
    expect(inside.text()).toContain("contains the factory data folder");
  });

  it("the token never shows in output", async () => {
    git(repo, "remote", "add", "origin", bare);
    const token = "ghp_neverprinted0123456789";
    const c = io({ env: { APPTORIA_HOME: home, GITHUB_TOKEN: token } });
    expect(await run(["publish", "demo-app", "--yes"], c.io)).toBe(0);
    expect(c.text()).not.toContain(token);
  });
});

describe("push is human-only (design 12)", () => {
  it("ProjectPublisher and GitRemotePublisher are used only by publish-command.ts", () => {
    const packages = fileURLToPath(new URL("../../", import.meta.url));
    const allowed = new Set([
      "core/src/ports.ts",
      "adapters/src/git/git-remote-publisher.ts",
      "adapters/src/index.ts",
      "cli/src/publish-command.ts",
    ]);
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist" || name === "test") continue;
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) walk(abs);
        else if (name.endsWith(".ts")) {
          const rel = relative(packages, abs).split("\\").join("/");
          if (!rel.includes("/src/")) continue;
          const text = readFileSync(abs, "utf8");
          if (/\b(ProjectPublisher|GitRemotePublisher)\b/.test(text) && !allowed.has(rel)) {
            offenders.push(rel);
          }
        }
      }
    };
    walk(packages);
    expect(offenders).toEqual([]);
    // And publish-command.ts is reached only from the CLI dispatch.
    const importers: string[] = [];
    const findImporters = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist") continue;
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) findImporters(abs);
        else if (name.endsWith(".ts") && readFileSync(abs, "utf8").includes("publish-command.js")) {
          importers.push(relative(packages, abs).split("\\").join("/"));
        }
      }
    };
    findImporters(join(packages, "cli", "src"));
    findImporters(join(packages, "orchestrator", "src"));
    expect(importers).toEqual(["cli/src/run.ts"]);
  });
});
