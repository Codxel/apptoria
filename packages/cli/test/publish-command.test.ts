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

/** The notes the factory keeps in a product: never delivered. */
function addBrain(): void {
  mkdirSync(join(repo, "brain", "decisions"), { recursive: true });
  writeFileSync(join(repo, "brain", "factory.json"), "{}\n");
  writeFileSync(join(repo, "brain", "decisions", "0001-stack.md"), "# 0001. Stack\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "Record project notes from T-0001");
}

const remoteMain = () => {
  try {
    return git(bare, "rev-parse", "--verify", "--quiet", "refs/heads/main");
  } catch {
    return undefined;
  }
};

describe("apptoria publish", () => {
  it("no remote: exit 1 with the command to add one, and nothing changes", async () => {
    const c = io();
    expect(await run(["publish", "demo-app"], c.io)).toBe(1);
    expect(c.text()).toContain(
      "Product demo-app has no remote named origin. Create an empty repository",
    );
    expect(c.text()).toContain(
      "apptoria publish demo-app --url https://github.com/<owner>/<repo>.git",
    );
    const unknown = io();
    expect(await run(["publish", "nope"], unknown.io)).toBe(1);
    expect(unknown.text()).toContain("Product nope is not registered");
  });

  it("--url with --dry-run shows the delivery, pushes nothing, and adds no remote", async () => {
    addBrain();
    const c = io();
    expect(await run(["publish", "demo-app", "--url", bare, "--dry-run"], c.io)).toBe(0);
    expect(c.text()).toContain(`Remote origin: ${bare} (will be added)`);
    expect(c.text()).toContain("Delivery of main (local main at ");
    expect(c.text()).toContain("  Files delivered: 1");
    expect(c.text()).toContain("  Left out (factory internal): brain/ (2 file(s))");
    expect(c.text()).toContain(
      "  Parent: none, the remote has no main yet: the delivery is a root commit",
    );
    expect(c.text()).toMatch(/ {2}Message: Release \d{4}-\d\d-\d\d/);
    expect(c.text()).toContain("  Author: Test <test@example.com>");
    expect(c.text()).toContain("Dry run (nothing was pushed):");
    expect(c.text()).toContain("main: would be pushed");
    expect(remoteMain()).toBeUndefined();
    expect(git(repo, "remote")).toBe("");
  });

  it("needs --yes without a terminal; asks on a terminal; delivers with --yes and records it", async () => {
    addBrain();
    const localMain = git(repo, "rev-parse", "main");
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
    const delivered = remoteMain() as string;
    expect(accepted.text()).toContain(`main: pushed ${delivered.slice(0, 7)}`);
    expect(delivered).not.toBe(localMain);
    expect(git(repo, "rev-parse", "main")).toBe(localMain);
    expect(git(repo, "rev-parse", "refs/apptoria/delivery/main")).toBe(delivered);
    expect(git(bare, "ls-tree", "-r", "--name-only", "main")).toBe("README.md");
    expect(git(bare, "rev-parse", "main:README.md")).toBe(git(repo, "rev-parse", "main:README.md"));
    expect(git(repo, "remote", "get-url", "origin")).toBe(bare);

    const again = io();
    expect(await run(["publish", "demo-app", "--yes"], again.io)).toBe(0);
    expect(again.text()).toContain(`  Parent: ${delivered.slice(0, 7)} Release `);
    expect(again.text()).toContain("main: up to date, nothing to deliver");
    expect(again.text()).toContain("Nothing was pushed.");
    expect(remoteMain()).toBe(delivered);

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
      lastPublication: { result: string; sha: string };
    }[];
    expect(parsed[0]).toMatchObject({
      projectId: "demo-app",
      lastPublication: { result: "up_to_date", sha: delivered },
    });
  });

  it("a second delivery parents on the first, with --message and --tag; history stays neutral", async () => {
    addBrain();
    git(repo, "remote", "add", "origin", bare);
    expect(await run(["publish", "demo-app", "--yes"], io().io)).toBe(0);
    const first = remoteMain() as string;
    writeFileSync(join(repo, "app.txt"), "app\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "Merge T-0002: add the app");
    const c = io();
    expect(
      await run(
        ["publish", "demo-app", "--yes", "--message", "First public version", "--tag", "v1.0.0"],
        c.io,
      ),
    ).toBe(0);
    expect(c.text()).toContain(`  Parent: ${first.slice(0, 7)} Release `);
    expect(c.text()).toContain("  Message: First public version");
    expect(c.text()).toContain("  Tag: v1.0.0");
    const second = remoteMain() as string;
    expect(git(bare, "log", "--format=%P", "-n", "1", "main")).toBe(first);
    expect(git(bare, "rev-parse", "refs/tags/v1.0.0")).toBe(second);
    expect(git(bare, "for-each-ref", "--format=%(refname)").split("\n").sort()).toEqual([
      "refs/heads/main",
      "refs/tags/v1.0.0",
    ]);
    const log = git(bare, "log", "--format=%s %b %an %ae", "main");
    expect(log).not.toMatch(/T-\d{4}|apptoria|factory|brain/i);
    expect(git(bare, "rev-list", "--all", "--", "brain")).toBe("");

    // The same tag on a later delivery is refused before anything is pushed.
    writeFileSync(join(repo, "app.txt"), "app 2\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "more");
    const retag = io();
    expect(await run(["publish", "demo-app", "--yes", "--tag", "v1.0.0"], retag.io)).toBe(1);
    expect(retag.text()).toContain("The remote already has a tag v1.0.0 on another commit");
    expect(remoteMain()).toBe(second);
  });

  it("refuses other branches, local tags, a leaky message, and a missing identity", async () => {
    git(repo, "remote", "add", "origin", bare);
    git(repo, "branch", "factory/T-0001-x");
    git(repo, "tag", "v1");
    const branch = io();
    expect(
      await run(["publish", "demo-app", "--yes", "--branch", "factory/T-0001-x"], branch.io),
    ).toBe(1);
    expect(branch.text()).toContain("Refusing --branch: publish delivers only the product");
    const tags = io();
    expect(await run(["publish", "demo-app", "--yes", "--tags"], tags.io)).toBe(1);
    expect(tags.text()).toContain("Refusing --tags");
    expect(tags.text()).toContain("--tag <name>");
    const leaky = io();
    expect(
      await run(["publish", "demo-app", "--yes", "--message", "Merge T-0001: login"], leaky.io),
    ).toBe(1);
    expect(leaky.text()).toContain('Refusing the message "Merge T-0001: login"');
    expect(leaky.text()).toContain("task_id");
    const factoryTag = io();
    expect(await run(["publish", "demo-app", "--yes", "--tag", "apptoria-1"], factoryTag.io)).toBe(
      1,
    );
    expect(factoryTag.text()).toContain('Refusing the tag "apptoria-1"');

    git(repo, "config", "user.name", "");
    const anonymous = io();
    expect(await run(["publish", "demo-app", "--yes"], anonymous.io)).toBe(1);
    expect(anonymous.text()).toContain("none is set for the product repo");
    expect(anonymous.text()).toContain(`git -C "${repo}" config user.name "Your Name"`);
    git(repo, "config", "user.name", "ApptorIA Factory");
    git(repo, "config", "user.email", "factory@apptoria.local");
    const factoryIdentity = io();
    expect(await run(["publish", "demo-app", "--yes"], factoryIdentity.io)).toBe(1);
    expect(factoryIdentity.text()).toContain("set to the factory's identity");
    expect(git(bare, "for-each-ref", "--format=%(refname)")).toBe("");
  });

  it("a remote with commits that are not ours: a warning, then a fast-forward delivery", async () => {
    git(repo, "remote", "add", "origin", bare);
    expect(await run(["publish", "demo-app", "--yes"], io().io)).toBe(0);
    const other = join(base, "other");
    git(base, "clone", "-q", bare, other);
    git(other, "config", "user.name", "Other");
    git(other, "config", "user.email", "other@example.com");
    git(other, "config", "commit.gpgsign", "false");
    writeFileSync(join(other, "b.txt"), "b\n");
    git(other, "add", "-A");
    git(other, "commit", "-q", "-m", "theirs");
    git(other, "push", "-q", "origin", "main");
    const theirs = remoteMain() as string;
    writeFileSync(join(repo, "c.txt"), "c\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "ours");
    const c = io();
    expect(await run(["publish", "demo-app", "--yes"], c.io)).toBe(0);
    expect(c.text()).toContain(
      "Warning: the remote main has 1 commit(s) that did not come from this product's deliveries:",
    );
    expect(c.text()).toMatch(/ {4}[0-9a-f]{7} theirs/);
    expect(git(bare, "log", "--format=%P", "-n", "1", "main")).toBe(theirs);
    expect(git(bare, "ls-tree", "-r", "--name-only", "main").split("\n").sort()).toEqual([
      "README.md",
      "c.txt",
    ]);
  });

  it("a remote that holds an earlier publish of the local history: a warning about it", async () => {
    addBrain();
    git(repo, "push", "-q", bare, "main:main");
    git(repo, "remote", "add", "origin", bare);
    const c = io();
    expect(await run(["publish", "demo-app", "--yes"], c.io)).toBe(0);
    expect(c.text()).toContain(
      "Warning: the remote history already contains factory-internal paths (brain/) from an earlier publish.",
    );
    expect(c.text()).toContain("rewriting the remote history is the Operator's call");
    expect(c.text()).not.toContain("did not come from this product's deliveries");
    expect(git(bare, "ls-tree", "-r", "--name-only", "main")).toBe("README.md");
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
    // A secret file under brain/ is refused too, never silently left out.
    git(repo, "rm", "-q", "-r", "--cached", ".env", ".apptoria");
    mkdirSync(join(repo, "brain"), { recursive: true });
    writeFileSync(join(repo, "brain", ".env.local"), "SECRET=2\n");
    git(repo, "add", "-f", "brain/.env.local");
    git(repo, "commit", "-q", "-m", "oops again");
    const inBrain = io();
    expect(await run(["publish", "demo-app", "--yes"], inBrain.io)).toBe(1);
    expect(inBrain.text()).toContain(
      "Refusing to publish main: it contains factory data or secret files: brain/.env.local",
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
