import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { GitOptions, GitResult } from "../src/git/git.js";
import {
  forbiddenPaths,
  GitRemotePublisher,
  hasUrlCredentials,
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

describe("GitRemotePublisher against a local bare repository (P1)", () => {
  it("first push, up to date, and a non-fast-forward is rejected", async () => {
    const info = await publisher.inspect(project, "origin");
    expect(info).toEqual({
      url: bare,
      defaultBranch: "main",
      headSha: sh(repo, "rev-parse", "main"),
    });
    const before = await publisher.remoteRefs(project, "origin");
    expect("refs" in before && before.refs.size).toBe(0);
    expect(await publisher.standing(project, "refs/heads/main", undefined)).toEqual({
      kind: "new",
      commits: 1,
    });

    expect(
      await publisher.push(project, { remote: "origin", refs: ["refs/heads/main"], dryRun: false }),
    ).toEqual([{ ref: "refs/heads/main", result: "pushed" }]);
    expect(remoteSha("refs/heads/main")).toBe(info.headSha);
    expect(
      await publisher.push(project, { remote: "origin", refs: ["refs/heads/main"], dryRun: false }),
    ).toEqual([{ ref: "refs/heads/main", result: "up_to_date" }]);

    const next = commit(repo, "a.txt", "a\n");
    const after = await publisher.remoteRefs(project, "origin");
    const onRemote = "refs" in after ? after.refs.get("refs/heads/main") : undefined;
    expect(await publisher.standing(project, "refs/heads/main", onRemote)).toEqual({
      kind: "ahead",
      commits: 1,
    });
    expect(
      (
        await publisher.push(project, {
          remote: "origin",
          refs: ["refs/heads/main"],
          dryRun: false,
        })
      )[0]?.result,
    ).toBe("pushed");
    expect(remoteSha("refs/heads/main")).toBe(next);

    // Someone else pushes to the remote; the local main is now behind and diverged.
    const other = join(base, "other");
    sh(base, "clone", "-q", bare, other);
    sh(other, "config", "user.name", "Other");
    sh(other, "config", "user.email", "other@example.com");
    const theirs = commit(other, "b.txt", "b\n");
    sh(other, "push", "-q", "origin", "main");
    commit(repo, "c.txt", "c\n");
    const now = await publisher.remoteRefs(project, "origin");
    expect(
      await publisher.standing(
        project,
        "refs/heads/main",
        "refs" in now ? now.refs.get("refs/heads/main") : undefined,
      ),
    ).toEqual({
      kind: "remote_ahead",
    });
    const rejected = await publisher.push(project, {
      remote: "origin",
      refs: ["refs/heads/main"],
      dryRun: false,
    });
    expect(rejected[0]?.result).toBe("rejected");
    expect(rejected[0]?.detail).toMatch(/rejected|fetch first|non-fast-forward/);
    // Never forced: the remote keeps their commit.
    expect(remoteSha("refs/heads/main")).toBe(theirs);
  });

  it("--dry-run pushes nothing; an extra branch and tags go only when named", async () => {
    sh(repo, "branch", "factory/T-0001-x");
    sh(repo, "branch", "feature");
    sh(repo, "tag", "-a", "v1", "-m", "v1");
    const dry = await publisher.push(project, {
      remote: "origin",
      refs: ["refs/heads/main"],
      dryRun: true,
    });
    expect(dry).toEqual([{ ref: "refs/heads/main", result: "pushed" }]);
    expect(remoteSha("refs/heads/main")).toBeUndefined();

    const refs = ["refs/heads/main", "refs/heads/feature", ...(await publisher.tags(project))];
    expect(refs).toEqual(["refs/heads/main", "refs/heads/feature", "refs/tags/v1"]);
    const results = await publisher.push(project, { remote: "origin", refs, dryRun: false });
    expect(results.map((r) => r.result)).toEqual(["pushed", "pushed", "pushed"]);
    expect(remoteSha("refs/heads/feature")).toBe(sh(repo, "rev-parse", "feature"));
    expect(remoteSha("refs/tags/v1")).toBe(sh(repo, "rev-parse", "v1"));
    // The task branch was not named, so it is not on the remote.
    expect(remoteSha("refs/heads/factory/T-0001-x")).toBeUndefined();
    const listed = await publisher.remoteRefs(project, "origin");
    expect(
      await publisher.standing(
        project,
        "refs/tags/v1",
        "refs" in listed ? listed.refs.get("refs/tags/v1") : undefined,
      ),
    ).toEqual({
      kind: "up_to_date",
    });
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

describe("product hooks are off for push (G4)", () => {
  it("push runs no product hook", async () => {
    const marker = join(base, "hook-ran.txt");
    const hooks = join(repo, ".githooks");
    mkdirSync(hooks, { recursive: true });
    const target = marker.replaceAll("\\", "/");
    for (const name of ["pre-push", "reference-transaction", "post-checkout"]) {
      const file = join(hooks, name);
      writeFileSync(file, `#!/bin/sh\necho ${name} >> "${target}"\n`);
      chmodSync(file, 0o755);
    }
    sh(repo, "config", "core.hooksPath", ".githooks");
    // Control: plain git runs them here.
    sh(repo, "branch", "control");
    expect(existsSync(marker)).toBe(true);
    rmSync(marker);
    const results = await publisher.push(project, {
      remote: "origin",
      refs: ["refs/heads/main"],
      dryRun: false,
    });
    expect(results[0]?.result).toBe("pushed");
    expect(existsSync(marker)).toBe(false);
  });
});
