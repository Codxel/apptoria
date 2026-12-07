import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type DeliveryIdentity,
  type DeliveryPlan,
  INTERNAL_DELIVERY_PATHS,
  internalEntries,
  type Project,
  type ProjectPublisher,
  type PushResult,
  type PushUpdate,
} from "@apptoria/core";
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

  /**
   * The product repo's own git identity (`user.name` and `user.email` as git reads them there:
   * the repo's config, then the Operator's global config), or undefined when either is unset.
   * The factory identity reaches git only as environment, so it is never read here.
   */
  async identity(project: Project): Promise<DeliveryIdentity | undefined> {
    const read = async (key: string) => {
      const result = await this.git(project, ["config", "--get", key]);
      return result.exitCode === 0 ? result.stdout.trim() : "";
    };
    const name = await read("user.name");
    const email = await read("user.email");
    return name && email ? { name, email } : undefined;
  }

  /**
   * Fetches the remote's `branch` into `refs/apptoria/remote/<branch>` (forced: it only mirrors
   * the remote) and returns its sha. Touches no branch and no working tree.
   */
  async fetchBranch(
    project: Project,
    remote: string,
    branch: string,
    token?: string,
  ): Promise<{ sha: string } | { error: string; auth: boolean }> {
    checkBranch(branch);
    const url = await this.remoteUrl(project, remote);
    const local = `refs/apptoria/remote/${branch}`;
    const result = await this.git(
      project,
      ["fetch", "--quiet", "--no-tags", remote, `+refs/heads/${branch}:${local}`],
      tokenGitEnv(url, token, this.baseEnv),
    );
    if (result.exitCode !== 0) {
      const text = scrubWith(token)(errorText(result));
      return {
        error: text || `git fetch exited ${result.exitCode}`,
        auth: AUTH_FAILURE.test(text),
      };
    }
    return { sha: await this.out(project, ["rev-parse", "--verify", `${local}^{commit}`]) };
  }

  /**
   * Builds the delivery commit (decision 0020, amended 2026-12-07): the tree of the local
   * default branch read into a temporary index, the factory-internal paths removed, written as a
   * tree, and committed with the Operator's identity on top of `parent` (or as a root commit).
   * The working tree, the real index, and every branch are left alone. No commit is made when
   * the stripped tree equals the parent's tree.
   */
  async prepareDelivery(
    project: Project,
    input: { defaultBranch: string; parent?: string; message: string; identity: DeliveryIdentity },
  ): Promise<DeliveryPlan> {
    checkBranch(input.defaultBranch);
    if (input.parent !== undefined) checkSha(input.parent);
    if (input.message.trim().length === 0) throw new Error("A delivery needs a message");
    const sourceSha = await this.out(project, [
      "rev-parse",
      "--verify",
      `refs/heads/${input.defaultBranch}^{commit}`,
    ]);
    const all = await this.treePaths(project, `refs/heads/${input.defaultBranch}`);
    const leftOut = internalEntries(all);
    const dir = mkdtempSync(join(tmpdir(), "apptoria-delivery-"));
    const index = { GIT_INDEX_FILE: join(dir, "index") };
    let tree: string;
    try {
      await this.must(project, ["read-tree", sourceSha], index);
      if (leftOut.length > 0) {
        await this.must(
          project,
          [
            "rm",
            "--cached",
            "-r",
            "-f",
            "-q",
            "--ignore-unmatch",
            "--",
            ...leftOut.map((e) => `:(literal)${e.entry}`),
          ],
          index,
        );
      }
      tree = (await this.must(project, ["write-tree"], index)).stdout.trim();
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
    const files = all.length - leftOut.reduce((n, e) => n + e.files, 0);
    const base = { sourceSha, tree, files, leftOut };
    if (input.parent !== undefined) {
      const parentTree = await this.out(project, ["rev-parse", `${input.parent}^{tree}`]);
      if (parentTree === tree) return { ...base, parent: input.parent };
    }
    const who = {
      GIT_AUTHOR_NAME: input.identity.name,
      GIT_AUTHOR_EMAIL: input.identity.email,
      GIT_COMMITTER_NAME: input.identity.name,
      GIT_COMMITTER_EMAIL: input.identity.email,
    };
    const commit = (
      await this.must(
        project,
        [
          "commit-tree",
          tree,
          ...(input.parent !== undefined ? ["-p", input.parent] : []),
          "-m",
          input.message,
        ],
        who,
      )
    ).stdout.trim();
    return {
      ...base,
      ...(input.parent !== undefined ? { parent: input.parent } : {}),
      commit,
    };
  }

  /**
   * What the remote history under `tip` holds that this product did not deliver: commits not
   * reachable from the last delivery or from the local default branch (an earlier publish of the
   * local history), and whether any commit touched a factory-internal path.
   */
  async remoteHistory(
    project: Project,
    tip: string,
    defaultBranch: string,
  ): Promise<{ foreign: number; foreignCommits: string[]; internalPaths: boolean }> {
    checkSha(tip);
    checkBranch(defaultBranch);
    const known = [`refs/heads/${defaultBranch}`];
    if (await this.deliveredSha(project, defaultBranch)) known.push(deliveryRef(defaultBranch));
    const range = [tip, "--not", ...known];
    const foreign = Number(await this.out(project, ["rev-list", "--count", ...range]));
    const foreignCommits =
      foreign > 0
        ? (await this.out(project, ["log", "-n", "5", "--format=%h %s", ...range]))
            .split("\n")
            .filter(Boolean)
        : [];
    const touched = await this.out(project, [
      "rev-list",
      "-n",
      "1",
      tip,
      "--",
      ...INTERNAL_DELIVERY_PATHS.map((p) => `:(icase)${p}`),
    ]);
    return { foreign, foreignCommits, internalPaths: touched.length > 0 };
  }

  /** The last delivered commit of `branch` (`refs/apptoria/delivery/<branch>`), or undefined. */
  async deliveredSha(project: Project, branch: string): Promise<string | undefined> {
    checkBranch(branch);
    const result = await this.git(project, [
      "rev-parse",
      "--verify",
      "--quiet",
      `${deliveryRef(branch)}^{commit}`,
    ]);
    const sha = result.stdout.trim();
    return result.exitCode === 0 && sha ? sha : undefined;
  }

  /** Records `sha` as the last delivered commit of `branch`. */
  async recordDelivery(project: Project, branch: string, sha: string): Promise<void> {
    checkBranch(branch);
    checkSha(sha);
    await this.must(project, ["update-ref", deliveryRef(branch), sha]);
  }

  /** The subject line of a commit, for the confirmation screen. */
  async subject(project: Project, sha: string): Promise<string> {
    checkSha(sha);
    return this.out(project, ["log", "-n", "1", "--format=%s", sha]);
  }

  private async must(
    project: Project,
    args: readonly string[],
    env: Record<string, string> = {},
  ): Promise<GitResult> {
    const result = await this.git(project, args, env);
    if (result.exitCode !== 0) {
      throw new Error(`git ${args[0]} failed: ${makeScrubber({})(errorText(result))}`);
    }
    return result;
  }

  /**
   * `git push [--dry-run] --porcelain <remote> <source>:<ref>` per update (the ref itself when a
   * plain ref is given), never forced, hooks off (design 10, step 5). A non-fast-forward or an
   * auth failure is `rejected`; any other failure is `failed`. Details are scrubbed.
   */
  async push(
    project: Project,
    input: { remote: string; refs: (string | PushUpdate)[]; token?: string; dryRun: boolean },
  ): Promise<PushResult[]> {
    const url = await this.remoteUrl(project, input.remote);
    if (url !== undefined && hasUrlCredentials(url)) {
      throw new Error("The remote URL has credentials in it; remove them first");
    }
    const env = tokenGitEnv(url, input.token, this.baseEnv);
    const clean = scrubWith(input.token);
    const results: PushResult[] = [];
    for (const update of input.refs) {
      const { ref, source } =
        typeof update === "string" ? { ref: update, source: undefined } : update;
      checkFullRef(ref);
      if (source !== undefined) checkSha(source);
      const args = [
        "push",
        "--porcelain",
        ...(input.dryRun ? ["--dry-run"] : []),
        input.remote,
        `${source ?? ref}:${ref}`,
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
    if (parts.length >= 2 && parts[1]?.endsWith(`:${ref}`)) return parts[0]?.charAt(0);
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

/** The local ref that keeps the last delivered commit of a branch. */
export function deliveryRef(branch: string): string {
  return `refs/apptoria/delivery/${branch}`;
}

/**
 * True for the identities the factory and its builder commit with: a delivery must carry the
 * Operator's own name, never one of these.
 */
export function isFactoryIdentity(identity: DeliveryIdentity): boolean {
  return /@apptoria\.(local|invalid)$/i.test(identity.email) || /\bapptoria\b/i.test(identity.name);
}

function checkBranch(branch: string): void {
  if (!/^[^\s\0-][^\s\0]*$/.test(branch) || branch.includes("..")) {
    throw new Error(`Invalid branch name: ${JSON.stringify(branch)}`);
  }
}

function checkSha(sha: string): void {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha))
    throw new Error(`Invalid commit: ${JSON.stringify(sha)}`);
}

function checkFullRef(ref: string): void {
  if (!/^refs\/(heads|tags)\/[^\s\0]+$/.test(ref) || ref.includes("..")) {
    throw new Error(`Invalid ref: ${JSON.stringify(ref)}`);
  }
}
