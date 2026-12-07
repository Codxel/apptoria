import { resolve } from "node:path";
import type { Project, ProjectPublisher, PushResult } from "@apptoria/core";
import { isSecretPath } from "@apptoria/hooks";
import { ensureNoHooksDir, type GitOptions, type GitResult, git } from "./git.js";
import { makeScrubber } from "./scrub.js";

export type GitRunner = (args: readonly string[], options: GitOptions) => Promise<GitResult>;

export type GitRemotePublisherOptions = {
  /** The empty folder used as `core.hooksPath` (design section 12), `<home>/tmp/no-hooks`. */
  noHooksDir: string;
  /** Runs git; injectable so tests can see the arguments and the environment. */
  run?: GitRunner;
  /** The environment git inherits, for existing `GIT_CONFIG_*` entries. Default `process.env`. */
  baseEnv?: Record<string, string | undefined>;
};

/** The only host a token is sent to (design 10, step 6). */
const GITHUB_HTTPS = /^https:\/\/github\.com\//i;
const SCHEME_USERINFO = /^([a-z][a-z0-9+.-]*):\/\/([^/@]*)@/i;

/**
 * True when a remote URL carries credentials (design 10, step 3): any user part in an http or
 * https URL (a token can sit there alone), or a password in any other scheme. `git@host:path`
 * and `ssh://git@host/path` carry none.
 */
export function hasUrlCredentials(url: string): boolean {
  const m = SCHEME_USERINFO.exec(url.trim());
  if (!m) return false;
  const scheme = (m[1] as string).toLowerCase();
  const userinfo = m[2] as string;
  if (scheme === "http" || scheme === "https") return userinfo.length > 0;
  return userinfo.includes(":");
}

/** The URL with any user part masked, for output and the `publications` table. */
export function maskUrl(url: string): string {
  const m = SCHEME_USERINFO.exec(url);
  if (!m) return url;
  const scheme = (m[1] as string).toLowerCase();
  const userinfo = m[2] as string;
  if (scheme === "http" || scheme === "https" || userinfo.includes(":")) {
    return url.replace(SCHEME_USERINFO, "$1://***@");
  }
  return url;
}

/**
 * The environment config that gives git a token for `https://github.com/` and nothing else
 * (design 10, step 6): never in the URL, in `argv`, or in git config on disk. Empty for another
 * host, an SSH URL, or no token. Entries the environment already has (`GIT_CONFIG_COUNT` in
 * `base`) are kept: the header is added after them, so on a clean environment it is
 * `GIT_CONFIG_COUNT=1`, `GIT_CONFIG_KEY_0`, `GIT_CONFIG_VALUE_0`.
 */
export function tokenGitEnv(
  url: string | undefined,
  token: string | undefined,
  base: Record<string, string | undefined> = process.env,
): Record<string, string> {
  if (!token || !url || !GITHUB_HTTPS.test(url.trim())) return {};
  const existing = Number.parseInt(base.GIT_CONFIG_COUNT ?? "0", 10);
  const index = Number.isInteger(existing) && existing > 0 ? existing : 0;
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: String(index + 1),
    [`GIT_CONFIG_KEY_${index}`]: "http.https://github.com/.extraheader",
    [`GIT_CONFIG_VALUE_${index}`]: `AUTHORIZATION: basic ${basic}`,
  };
}

/**
 * Paths a published tree must never hold (design 10, step 3): anything under `.apptoria/`, a
 * `factory.db`, and secret files by the rules of the hooks package (`.env`, `.env.*` except the
 * examples, key files).
 */
export function forbiddenPaths(paths: readonly string[]): string[] {
  return paths.filter((p) => {
    const segments = p.split(/[\\/]+/).filter(Boolean);
    if (segments.some((s) => s.toLowerCase() === ".apptoria")) return true;
    if (segments[segments.length - 1]?.toLowerCase() === "factory.db") return true;
    return isSecretPath(p);
  });
}

/** Where a local ref stands against the remote. */
export type RefStanding =
  | { kind: "new"; commits: number }
  | { kind: "ahead"; commits: number }
  | { kind: "up_to_date" }
  | { kind: "remote_ahead" };

function errorText(result: GitResult): string {
  return `${result.stderr}\n${result.stdout}`.trim();
}

const AUTH_FAILURE =
  /authentication failed|could not read username|permission denied|access denied|denied to|returned error: 40[13]|invalid username or password/i;

/**
 * `ProjectPublisher` with plain git (design 10). Every command runs with the product's hooks off,
 * a token goes to git only as environment config for that one process, and every message is
 * scrubbed of the token and of URL credentials.
 */
export class GitRemotePublisher implements ProjectPublisher {
  private readonly noHooksDir: string;
  private readonly run: GitRunner;
  private readonly baseEnv: Record<string, string | undefined>;

  constructor(options: GitRemotePublisherOptions) {
    this.noHooksDir = resolve(options.noHooksDir);
    this.run = options.run ?? git;
    this.baseEnv = options.baseEnv ?? process.env;
  }

  private git(
    project: Project,
    args: readonly string[],
    env: Record<string, string> = {},
  ): Promise<GitResult> {
    return this.run(args, {
      cwd: project.location,
      env: { GIT_TERMINAL_PROMPT: "0", ...env },
      allowFailure: true,
      noHooksDir: ensureNoHooksDir(this.noHooksDir),
    });
  }

  private async out(project: Project, args: readonly string[]): Promise<string> {
    const result = await this.git(project, args);
    if (result.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${makeScrubber({})(errorText(result))}`);
    }
    return result.stdout.trim();
  }

  /** The URL of a remote name, or undefined when there is none. A URL is returned as it is. */
  async remoteUrl(project: Project, remote: string): Promise<string | undefined> {
    if (!isRemoteName(remote)) return remote;
    const result = await this.git(project, ["remote", "get-url", remote]);
    const url = result.stdout.trim();
    return result.exitCode === 0 && url ? url : undefined;
  }

  /** `git remote add <name> <url>` in the product repo (design 10, step 2). */
  async addRemote(project: Project, name: string, url: string): Promise<void> {
    checkName(name);
    checkUrl(url);
    await this.out(project, ["remote", "add", name, url]);
  }

  async inspect(
    project: Project,
    remote: string,
  ): Promise<{ url?: string; defaultBranch: string; headSha: string }> {
    const url = await this.remoteUrl(project, remote);
    const main = await this.git(project, ["show-ref", "--verify", "--quiet", "refs/heads/main"]);
    let defaultBranch = "main";
    if (main.exitCode !== 0) {
      const list = await this.out(project, ["worktree", "list", "--porcelain"]);
      const line = list.split("\n").find((l) => l.startsWith("branch "));
      if (!line) throw new Error(`Cannot determine the default branch of ${project.location}`);
      defaultBranch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
    const headSha = await this.out(project, [
      "rev-parse",
      "--verify",
      `refs/heads/${defaultBranch}`,
    ]);
    return { ...(url ? { url } : {}), defaultBranch, headSha };
  }

  /** The local sha of a full ref, or undefined. */
  async refSha(project: Project, ref: string): Promise<string | undefined> {
    checkFullRef(ref);
    const result = await this.git(project, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]);
    const sha = result.stdout.trim();
    return result.exitCode === 0 && sha ? sha : undefined;
  }

  /** Every local tag, as full refs. */
  async tags(project: Project): Promise<string[]> {
    const out = await this.out(project, ["for-each-ref", "--format=%(refname)", "refs/tags"]);
    return out
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  }

  /** The paths in the tree of a ref (`git ls-tree -r --name-only`). */
  async treePaths(project: Project, ref: string): Promise<string[]> {
    checkFullRef(ref);
    const out = await this.git(project, [
      "-c",
      "core.quotePath=false",
      "ls-tree",
      "-r",
      "--name-only",
      "-z",
      ref,
    ]);
    if (out.exitCode !== 0) throw new Error(`Cannot list the files of ${ref}`);
    return out.stdout.split("\0").filter((p) => p.length > 0);
  }

  /**
   * The remote's branches and tags (`git ls-remote`), as full ref to sha. A failure (no network,
   * no access) returns the scrubbed reason.
   */
  async remoteRefs(
    project: Project,
    remote: string,
    token?: string,
  ): Promise<{ refs: Map<string, string> } | { error: string; auth: boolean }> {
    const url = await this.remoteUrl(project, remote);
    const result = await this.git(
      project,
      ["ls-remote", "--heads", "--tags", remote],
      tokenGitEnv(url, token, this.baseEnv),
    );
    if (result.exitCode !== 0) {
      const text = scrubWith(token)(errorText(result));
      return {
        error: text || `git ls-remote exited ${result.exitCode}`,
        auth: AUTH_FAILURE.test(text),
      };
    }
    const refs = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const [sha, ref] = line.trim().split("\t");
      if (sha && ref && !ref.endsWith("^{}")) refs.set(ref, sha);
    }
    return { refs };
  }

  /** How a local ref stands against the sha the remote has for it. */
  async standing(
    project: Project,
    ref: string,
    remoteSha: string | undefined,
  ): Promise<RefStanding> {
    const local = await this.refSha(project, ref);
    if (!local) throw new Error(`${ref} does not exist in ${project.location}`);
    // An annotated tag is listed by the remote with the sha of the tag object.
    const object = ref.startsWith("refs/tags/")
      ? (await this.out(project, ["rev-parse", ref])).trim()
      : local;
    if (remoteSha === undefined) {
      const count = Number(await this.out(project, ["rev-list", "--count", local]));
      return { kind: "new", commits: count };
    }
    if (remoteSha === local || remoteSha === object) return { kind: "up_to_date" };
    if (ref.startsWith("refs/tags/")) return { kind: "remote_ahead" };
    const known = await this.git(project, ["cat-file", "-e", `${remoteSha}^{commit}`]);
    if (known.exitCode !== 0) return { kind: "remote_ahead" };
    const ancestor = await this.git(project, ["merge-base", "--is-ancestor", remoteSha, local]);
    if (ancestor.exitCode !== 0) return { kind: "remote_ahead" };
    const count = Number(
      await this.out(project, ["rev-list", "--count", `${remoteSha}..${local}`]),
    );
    return { kind: "ahead", commits: count };
  }

  /**
   * `git push [--dry-run] --porcelain <remote> <ref>:<ref>` per ref, never forced, hooks off
   * (design 10, step 5). A non-fast-forward or an auth failure is `rejected`; any other failure
   * is `failed`. Details are scrubbed.
   */
  async push(
    project: Project,
    input: { remote: string; refs: string[]; token?: string; dryRun: boolean },
  ): Promise<PushResult[]> {
    const url = await this.remoteUrl(project, input.remote);
    if (url !== undefined && hasUrlCredentials(url)) {
      throw new Error("The remote URL has credentials in it; remove them first");
    }
    const env = tokenGitEnv(url, input.token, this.baseEnv);
    const clean = scrubWith(input.token);
    const results: PushResult[] = [];
    for (const ref of input.refs) {
      checkFullRef(ref);
      const args = [
        "push",
        "--porcelain",
        ...(input.dryRun ? ["--dry-run"] : []),
        input.remote,
        `${ref}:${ref}`,
      ];
      const result = await this.git(project, args, env);
      const flag = porcelainFlag(result.stdout, ref);
      const detail = clean(errorText(result));
      if (result.exitCode === 0) {
        results.push({ ref, result: flag === "=" ? "up_to_date" : "pushed" });
      } else if (flag === "!" || AUTH_FAILURE.test(detail)) {
        results.push({ ref, result: "rejected", detail });
      } else {
        results.push({
          ref,
          result: "failed",
          detail: detail || `git push exited ${result.exitCode}`,
        });
      }
    }
    return results;
  }
}

function scrubWith(token: string | undefined): (text: string) => string {
  return makeScrubber(token ? { GITHUB_TOKEN: token } : {});
}

/** The flag of the porcelain line for `ref` (`=` up to date, `!` rejected, ...). */
function porcelainFlag(stdout: string, ref: string): string | undefined {
  for (const line of stdout.split("\n")) {
    const parts = line.split("\t");
    if (parts.length >= 2 && parts[1]?.startsWith(`${ref}:`)) return parts[0]?.charAt(0);
  }
  return undefined;
}

const REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function isRemoteName(remote: string): boolean {
  return REMOTE_NAME.test(remote);
}

function checkName(name: string): void {
  if (!isRemoteName(name)) throw new Error(`Invalid remote name: ${JSON.stringify(name)}`);
}

/** A URL git may receive as an argument: no leading dash, no spaces, no credentials. */
export function checkUrl(url: string): void {
  if (url.length === 0 || url.startsWith("-") || /[\s\0]/.test(url)) {
    throw new Error(`Invalid remote URL: ${JSON.stringify(maskUrl(url))}`);
  }
  if (hasUrlCredentials(url)) throw new Error("A remote URL with credentials in it is refused");
}

function checkFullRef(ref: string): void {
  if (!/^refs\/(heads|tags)\/[^\s\0]+$/.test(ref) || ref.includes("..")) {
    throw new Error(`Invalid ref: ${JSON.stringify(ref)}`);
  }
}
