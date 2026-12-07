import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Project, PushResult } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitOptions, GitResult } from "../src/git/git.js";
import {
  deliveryRef,
  forbiddenPaths,
  GitRemotePublisher,
  hasUrlCredentials,
  isFactoryIdentity,
  maskUrl,
  tokenGitEnv,
} from "../src/git/git-remote-publisher.js";
import { scrub } from "../src/git/scrub.js";
import { makeRepo, sh, tempBase, writeIn } from "./git-helpers.js";

let base: string;
let repo: string;
let bare: string;
let publisher: GitRemotePublisher;
let project: Project;

beforeEach(() => {
  base = tempBase("apptoria-publish-");
  repo = makeRepo(base, "product");
  bare = join(base, "remote.git");
  sh(base, "init", "--bare", "-q", "-b", "main", bare);
  sh(repo, "remote", "add", "origin", bare);
  publisher = new GitRemotePublisher({ noHooksDir: join(base, "home", "tmp", "no-hooks") });
  project = {
    tenantId: "local",
    projectId: "product",
    location: repo,
    createdAt: "2026-12-07T00:00:00.000Z",
  };
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true, maxRetries: 3 });
});

function commit(cwd: string, rel: string, text: string): string {
  writeIn(cwd, rel, text);
  sh(cwd, "add", "-A");
  sh(
    cwd,
    "-c",
    `core.hooksPath=${join(base, "test-no-hooks")}`,
    "commit",
    "-q",
    "-m",
    `change ${rel}`,
  );
  return sh(cwd, "rev-parse", "HEAD");
}

const remoteSha = (ref: string) => {
  try {
    return sh(bare, "rev-parse", "--verify", "--quiet", ref);
  } catch {
    return undefined;
  }
};

const OPERATOR = { name: "Pat Operator", email: "operator@example.com" };

/** A product the way the factory leaves it: brain/ notes and factory commit messages. */
function factoryHistory(): void {
  writeIn(repo, "brain/factory.json", "{}\n");
  writeIn(repo, "brain/decisions/0001-stack.md", "# 0001. Stack\n");
  sh(repo, "add", "-A");
  sh(repo, "-c", "user.name=ApptorIA Factory", "commit", "-q", "-m", "Start Demo");
  sh(repo, "checkout", "-q", "-b", "factory/T-0001-page");
  writeIn(repo, "src/page.ts", "export const page = 1;\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "T-0001: add the page");
  sh(repo, "checkout", "-q", "main");
  sh(repo, "merge", "-q", "--no-ff", "-m", "Merge T-0001: add the page", "factory/T-0001-page");
  sh(repo, "branch", "factory/brain/T-0001");
  writeIn(repo, "brain/lessons/page.md", "# Lesson\n");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-q", "-m", "Record project notes from T-0001");
}

/** One publish the way the CLI runs it, minus the screen. */
async function deliver(message = "Release 2026-12-07") {
  const listed = await publisher.remoteRefs(project, "origin");
  if (!("refs" in listed)) throw new Error(listed.error);
  let parent: string | undefined;
  if (listed.refs.has("refs/heads/main")) {
    const fetched = await publisher.fetchBranch(project, "origin", "main");
    if (!("sha" in fetched)) throw new Error(fetched.error);
    parent = fetched.sha;
  }
  const plan = await publisher.prepareDelivery(project, {
    defaultBranch: "main",
    ...(parent !== undefined ? { parent } : {}),
    message,
    identity: OPERATOR,
  });
  let results: PushResult[] = [];
  if (plan.commit !== undefined) {
    results = await publisher.push(project, {
      remote: "origin",
      refs: [{ ref: "refs/heads/main", source: plan.commit }],
      dryRun: false,
    });
    if (results[0]?.result === "pushed") {
      await publisher.recordDelivery(project, "main", plan.commit);
    }
  }
  return { plan, results };
}

const remoteFiles = (ref = "main") =>
  sh(bare, "-c", "core.quotePath=false", "ls-tree", "-r", "--name-only", ref)
    .split("\n")
    .filter(Boolean)
    .sort();

describe("GitRemotePublisher delivery against a local bare repository (P1)", () => {
  it("first publish: a root commit by the Operator without brain/, local state untouched", async () => {
    factoryHistory();
    const localMain = sh(repo, "rev-parse", "main");
    const head = sh(repo, "symbolic-ref", "HEAD");
    const info = await publisher.inspect(project, "origin");
    expect(info).toEqual({ url: bare, defaultBranch: "main", headSha: localMain });
    const before = await publisher.remoteRefs(project, "origin");
    expect("refs" in before && before.refs.size).toBe(0);

    const { plan, results } = await deliver();
    expect(results).toEqual([{ ref: "refs/heads/main", result: "pushed" }]);
    expect(plan.sourceSha).toBe(localMain);
    expect(plan.parent).toBeUndefined();
    expect(plan.files).toBe(2);
    expect(plan.leftOut).toEqual([{ entry: "brain", files: 3 }]);
    expect(remoteSha("refs/heads/main")).toBe(plan.commit);

    // One root commit, the product's files only, byte for byte the local blobs.
    expect(sh(bare, "rev-list", "--count", "main")).toBe("1");
    expect(sh(bare, "log", "-n", "1", "--format=%P", "main")).toBe("");
    expect(remoteFiles()).toEqual(["README.md", "src/page.ts"]);
    for (const file of ["README.md", "src/page.ts"]) {
      expect(sh(bare, "rev-parse", `main:${file}`)).toBe(sh(repo, "rev-parse", `main:${file}`));
    }
    expect(sh(bare, "log", "-n", "1", "--format=%an <%ae>|%cn <%ce>|%s", "main")).toBe(
      "Pat Operator <operator@example.com>|Pat Operator <operator@example.com>|Release 2026-12-07",
    );
    // Only the branch went: no task branch, no brain branch, no tag.
    expect(sh(bare, "for-each-ref", "--format=%(refname)")).toBe("refs/heads/main");

    // The working tree, the index, HEAD, and the local main are as they were.
    expect(sh(repo, "rev-parse", "main")).toBe(localMain);
    expect(sh(repo, "symbolic-ref", "HEAD")).toBe(head);
    expect(sh(repo, "status", "--porcelain")).toBe("");
    expect(sh(repo, "ls-files", "brain").split("\n")).toHaveLength(3);
    expect(await publisher.deliveredSha(project, "main")).toBe(plan.commit);
    expect(sh(repo, "rev-parse", deliveryRef("main"))).toBe(plan.commit);
  });

  it("second publish parents on the first; brain-only changes are up to date", async () => {
    factoryHistory();
    const first = await deliver();
    commit(repo, "src/more.ts", "export const more = 2;\n");
    const second = await deliver("Second release");
    expect(second.plan.parent).toBe(first.plan.commit);
    expect(second.results[0]?.result).toBe("pushed");
    expect(sh(bare, "log", "--format=%s|%P", "main").split("\n")).toEqual([
      `Second release|${first.plan.commit}`,
      "Release 2026-12-07|",
    ]);
    expect(remoteFiles()).toEqual(["README.md", "src/more.ts", "src/page.ts"]);

    // A change under brain/ only: nothing to deliver, nothing pushed.
    commit(repo, "brain/lessons/other.md", "# Other\n");
    const third = await deliver();
    expect(third.plan.commit).toBeUndefined();
    expect(third.plan.parent).toBe(second.plan.commit);
    expect(third.results).toEqual([]);
    expect(remoteSha("refs/heads/main")).toBe(second.plan.commit);
    const history = await publisher.remoteHistory(project, second.plan.commit as string, "main");
    expect(history).toEqual({ foreign: 0, foreignCommits: [], internalPaths: false });
  });

  it("the delivered history holds no task ids, factory words, or brain paths", async () => {
    factoryHistory();
    await deliver();
    commit(repo, "src/x.ts", "x\n");
    await deliver("Second release");
    const log = sh(bare, "log", "--format=%s%n%b%n%an %ae%n%cn %ce", "main");
    expect(log).not.toMatch(/T-\d{4}/);
    expect(log).not.toMatch(/apptoria|factory|merge|notes/i);
    const touched = sh(
      bare,
      "-c",
      "core.quotePath=false",
      "log",
      "--name-only",
      "--format=",
      "main",
    );
    expect(touched).not.toMatch(/(^|\n)brain\//);
    expect(sh(bare, "rev-list", "--all", "--", "brain")).toBe("");
  });

  it("a remote with foreign commits: the delivery parents on them and pushes fast-forward", async () => {
    factoryHistory();
    const first = await deliver();
    const other = join(base, "other");
    sh(base, "clone", "-q", bare, other);
    sh(other, "config", "user.name", "Other");
    sh(other, "config", "user.email", "other@example.com");
    const theirs = commit(other, "b.txt", "b\n");
    sh(other, "push", "-q", "origin", "main");
    commit(repo, "c.txt", "c\n");

    const fetched = await publisher.fetchBranch(project, "origin", "main");
    expect(fetched).toEqual({ sha: theirs });
    const history = await publisher.remoteHistory(project, theirs, "main");
    expect(history.foreign).toBe(1);
    expect(history.foreignCommits[0]).toMatch(/change b\.txt$/);
    expect(history.internalPaths).toBe(false);

    const { plan, results } = await deliver();
    expect(plan.parent).toBe(theirs);
    expect(results[0]?.result).toBe("pushed");
    expect(sh(bare, "log", "--format=%H", "main").split("\n")).toEqual([
      plan.commit,
      theirs,
      first.plan.commit,
    ]);
    // The delivered files are the local main's: b.txt is not in it.
    expect(remoteFiles()).toEqual(["README.md", "c.txt", "src/page.ts"]);
  });

  it("a remote that holds an earlier publish of the local history: reported, parented on", async () => {
    factoryHistory();
    sh(repo, "push", "-q", bare, "main:main");
    const tip = sh(bare, "rev-parse", "main");
    const history = await publisher.remoteHistory(project, tip, "main");
    expect(history).toEqual({ foreign: 0, foreignCommits: [], internalPaths: true });
    const { plan, results } = await deliver();
    expect(plan.parent).toBe(tip);
    expect(results[0]?.result).toBe("pushed");
    expect(remoteFiles()).toEqual(["README.md", "src/page.ts"]);
  });

  it("the Operator's identity: read from the product repo, missing when unset", async () => {
    expect(await publisher.identity(project)).toEqual({ name: "Test", email: "test@example.com" });
    // An empty local value hides any global one.
    sh(repo, "config", "user.name", "");
    expect(await publisher.identity(project)).toBeUndefined();
    expect(isFactoryIdentity({ name: "ApptorIA Factory", email: "factory@apptoria.local" })).toBe(
      true,
    );
    expect(isFactoryIdentity({ name: "Builder", email: "builder@apptoria.invalid" })).toBe(true);
    expect(isFactoryIdentity(OPERATOR)).toBe(false);
  });

  it("a plain ref push, a dry run, and a non-fast-forward rejection", async () => {
    const dry = await publisher.push(project, {
      remote: "origin",
      refs: ["refs/heads/main"],
      dryRun: true,
    });
    expect(dry).toEqual([{ ref: "refs/heads/main", result: "pushed" }]);
    expect(remoteSha("refs/heads/main")).toBeUndefined();
    const { plan } = await deliver();
    // A delivery built on no parent cannot replace the remote branch: never forced.
    const orphan = await publisher.prepareDelivery(project, {
      defaultBranch: "main",
      message: "Other",
      identity: OPERATOR,
    });
    const rejected = await publisher.push(project, {
      remote: "origin",
      refs: [{ ref: "refs/heads/main", source: orphan.commit as string }],
      dryRun: false,
    });
    expect(rejected[0]?.result).toBe("rejected");
    expect(rejected[0]?.detail).toMatch(/rejected|fetch first|non-fast-forward/);
    expect(remoteSha("refs/heads/main")).toBe(plan.commit);
    // A tag on the delivery.
    const tagged = await publisher.push(project, {
      remote: "origin",
      refs: [{ ref: "refs/tags/v1", source: plan.commit as string }],
      dryRun: false,
    });
    expect(tagged).toEqual([{ ref: "refs/tags/v1", result: "pushed" }]);
    expect(remoteSha("refs/tags/v1")).toBe(plan.commit);
    await expect(
      publisher.push(project, {
        remote: "origin",
        refs: [{ ref: "refs/heads/main", source: "main" }],
        dryRun: false,
      }),
    ).rejects.toThrow("Invalid commit");
  });

  it("adds a remote, refuses an invalid one, and pushes to a URL directly", async () => {
    sh(repo, "remote", "remove", "origin");
    expect((await publisher.inspect(project, "origin")).url).toBeUndefined();
    expect(await publisher.remoteUrl(project, bare)).toBe(bare);
    const dry = await publisher.push(project, {
      remote: bare,
      refs: ["refs/heads/main"],
      dryRun: true,
    });
    expect(dry[0]?.result).toBe("pushed");
    await expect(publisher.addRemote(project, "origin", "--upload-pack=x")).rejects.toThrow(
      "Invalid remote URL",
    );
    await expect(
      publisher.addRemote(project, "origin", "https://u:p@example.com/x.git"),
    ).rejects.toThrow("credentials");
    await publisher.addRemote(project, "origin", bare);
    expect(sh(repo, "remote", "get-url", "origin")).toBe(bare);
  });

  it("an unreachable remote is reported, not thrown", async () => {
    sh(repo, "remote", "set-url", "origin", join(base, "nowhere.git"));
    const result = await publisher.remoteRefs(project, "origin");
    expect("error" in result).toBe(true);
    const pushed = await publisher.push(project, {
      remote: "origin",
      refs: ["refs/heads/main"],
      dryRun: false,
    });
    expect(pushed[0]?.result).toBe("failed");
  });
});

describe("token handling (P2)", () => {
  const token = "ghp_0123456789abcdefghij";

  /** A git stand-in that records every call and answers like git would. */
  function recorder(url: string, baseEnv: Record<string, string | undefined> = {}) {
    const calls: { args: readonly string[]; env: Record<string, string> }[] = [];
    const run = async (args: readonly string[], options: GitOptions): Promise<GitResult> => {
      calls.push({ args, env: options.env ?? {} });
      if (args[0] === "remote" && args[1] === "get-url")
        return { stdout: `${url}\n`, stderr: "", exitCode: 0 };
      if (args[0] === "push") {
        return {
          stdout: "",
          stderr: `remote: Invalid username or password. ${token} ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
          exitCode: 128,
        };
      }
      if (args[0] === "ls-remote") return { stdout: "", stderr: "", exitCode: 0 };
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    return {
      calls,
      publisher: new GitRemotePublisher({ noHooksDir: join(base, "nh"), run, baseEnv }),
    };
  }

  it("github.com over HTTPS: three GIT_CONFIG values in the child environment, nothing in argv", async () => {
    const { calls, publisher: p } = recorder("https://github.com/acme/app.git");
    const results = await p.push(project, {
      remote: "origin",
      refs: ["refs/heads/main"],
      token,
      dryRun: false,
    });
    await p.remoteRefs(project, "origin", token);
    const push = calls.find((c) => c.args[0] === "push");
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    expect(push?.env).toMatchObject({
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${basic}`,
    });
    expect(calls.find((c) => c.args[0] === "ls-remote")?.env.GIT_CONFIG_COUNT).toBe("1");
    for (const call of calls) {
      expect(call.args.join(" ")).not.toContain(token);
      expect(call.args.join(" ")).not.toContain(basic);
      expect(call.env.GITHUB_TOKEN).toBeUndefined();
    }
    // An auth failure is rejected, and the detail is scrubbed.
    expect(results[0]?.result).toBe("rejected");
    expect(results[0]?.detail).not.toContain(token);
    expect(results[0]?.detail).not.toContain(basic);
    expect(process.env.GIT_CONFIG_VALUE_0 ?? "").not.toContain(basic);
  });

  it("keeps GIT_CONFIG entries the environment already has", async () => {
    const { calls, publisher: p } = recorder("https://github.com/acme/app.git", {
      GIT_CONFIG_COUNT: "2",
    });
    await p.push(project, { remote: "origin", refs: ["refs/heads/main"], token, dryRun: false });
    const env = calls.find((c) => c.args[0] === "push")?.env ?? {};
    expect(env.GIT_CONFIG_COUNT).toBe("3");
    expect(env.GIT_CONFIG_KEY_2).toBe("http.https://github.com/.extraheader");
    expect(env.GIT_CONFIG_KEY_0).toBeUndefined();
  });

  it("other hosts, SSH URLs, and no token get no GIT_CONFIG values", async () => {
    for (const url of [
      "https://gitlab.com/acme/app.git",
      "git@github.com:acme/app.git",
      "ssh://git@github.com/acme/app.git",
    ]) {
      const { calls, publisher: p } = recorder(url);
      await p.push(project, { remote: "origin", refs: ["refs/heads/main"], token, dryRun: false });
      expect(calls.find((c) => c.args[0] === "push")?.env.GIT_CONFIG_COUNT).toBeUndefined();
    }
    expect(tokenGitEnv("https://github.com/a/b.git", undefined)).toEqual({});
    expect(tokenGitEnv(undefined, token)).toEqual({});
    expect(tokenGitEnv("https://github.com.evil.example/a.git", token)).toEqual({});
  });

  it("scrub masks the token and its base64 forms", () => {
    const basic = Buffer.from(`x-access-token:${token}`).toString("base64");
    const text = `token ${token} header AUTHORIZATION: basic ${basic} raw ${Buffer.from(token).toString("base64")}`;
    const out = scrub(text, { GITHUB_TOKEN: token });
    expect(out).not.toContain(token);
    expect(out).not.toContain(basic);
    expect(out).not.toContain(Buffer.from(token).toString("base64"));
  });
});

describe("preflight rules (P3)", () => {
  it("URL credentials are found and masked", () => {
    expect(hasUrlCredentials("https://x-access-token:ghp_abc@github.com/a/b.git")).toBe(true);
    expect(hasUrlCredentials("https://ghp_abc@github.com/a/b.git")).toBe(true);
    expect(hasUrlCredentials("ssh://git:secret@host/a.git")).toBe(true);
    expect(hasUrlCredentials("https://github.com/a/b.git")).toBe(false);
    expect(hasUrlCredentials("git@github.com:a/b.git")).toBe(false);
    expect(hasUrlCredentials("ssh://git@github.com/a/b.git")).toBe(false);
    expect(hasUrlCredentials("/srv/git/app.git")).toBe(false);
    expect(maskUrl("https://user:pass@github.com/a/b.git")).toBe("https://***@github.com/a/b.git");
    expect(maskUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
  });

  it("factory data and secret files are forbidden in a published tree", () => {
    expect(
      forbiddenPaths([
        "src/index.ts",
        ".env",
        "config/.env.local",
        ".env.example",
        ".apptoria/factory.db",
        "data/factory.db",
        "keys/server.pem",
        "docs/README.md",
      ]),
    ).toEqual([
      ".env",
      "config/.env.local",
      ".apptoria/factory.db",
      "data/factory.db",
      "keys/server.pem",
    ]);
  });

  it("treePaths lists the files of a ref", async () => {
    commit(repo, ".env", "SECRET=1\n");
    const paths = await publisher.treePaths(project, "refs/heads/main");
    expect(paths.sort()).toEqual([".env", "README.md"]);
    expect(forbiddenPaths(paths)).toEqual([".env"]);
  });
});

describe("product hooks are off for publish (G4)", () => {
  it("a delivery runs no product hook", async () => {
    const marker = join(base, "hook-ran.txt");
    const hooks = join(repo, ".githooks");
    mkdirSync(hooks, { recursive: true });
    const target = marker.replaceAll("\\", "/");
    for (const name of [
      "pre-push",
      "reference-transaction",
      "post-checkout",
      "pre-commit",
      "post-commit",
      "post-index-change",
    ]) {
      const file = join(hooks, name);
      writeFileSync(file, `#!/bin/sh\necho ${name} >> "${target}"\n`);
      chmodSync(file, 0o755);
    }
    sh(repo, "config", "core.hooksPath", ".githooks");
    // Control: plain git runs them here.
    sh(repo, "branch", "control");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    // The whole delivery: fetch, temporary index, commit-tree, push, and the delivery ref.
    const { results } = await deliver();
    expect(results[0]?.result).toBe("pushed");
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
    commit(repo, "more.txt", "more\n");
    // The test's own `git add` ran post-index-change; only the second delivery counts.
    rmSync(marker, { force: true });
    expect((await deliver()).results[0]?.result).toBe("pushed");
    expect(existsSync(marker) ? readFileSync(marker, "utf8") : "").toBe("");
  });
});
