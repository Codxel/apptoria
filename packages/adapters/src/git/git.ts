import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { makeScrubber } from "./scrub.js";

export type GitResult = { stdout: string; stderr: string; exitCode: number };

export type GitOptions = {
  cwd: string;
  /** Extra environment, merged over the fixed identity. */
  env?: Record<string, string>;
  /** Resolve with the exit code instead of throwing on a non-zero exit. */
  allowFailure?: boolean;
  /**
   * An empty folder used as `core.hooksPath`, so the repository's own hooks never run for this
   * command (design section 12). Set on every git command the factory runs in a product repo.
   */
  noHooksDir?: string;
};

/** Identity used for commits the factory itself makes (the builder sets its own via env). */
export const FACTORY_GIT_IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "ApptorIA Factory",
  GIT_AUTHOR_EMAIL: "factory@apptoria.local",
  GIT_COMMITTER_NAME: "ApptorIA Factory",
  GIT_COMMITTER_EMAIL: "factory@apptoria.local",
};

/**
 * A failed git command. The message, `args`, and `stderr` are scrubbed (design section 12): token
 * values of the environment and `user:pass@` URL credentials are masked.
 */
export class GitError extends Error {
  readonly args: readonly string[];
  readonly stderr: string;

  constructor(
    args: readonly string[],
    readonly exitCode: number,
    stderr: string,
    env: Record<string, string | undefined> = process.env,
  ) {
    const clean = makeScrubber(env);
    const safeArgs = args.map(clean);
    const safeStderr = clean(stderr);
    super(`git ${safeArgs.join(" ")} failed (exit ${exitCode}): ${safeStderr.trim()}`);
    this.name = "GitError";
    this.args = safeArgs;
    this.stderr = safeStderr;
  }
}

/**
 * Waits between tries when git finds another git process's lock file (two tasks of one product
 * starting together, design 11): five tries in all.
 */
export const GIT_LOCK_RETRY_DELAYS_MS: readonly number[] = [100, 250, 500, 1000];

/** True when git failed only because another git process holds a lock in the repository. */
export function isGitLockError(stderr: string): boolean {
  return /index\.lock|packed-refs\.lock|another git process|\.lock'?: File exists/i.test(stderr);
}

/**
 * The no-hooks folder, created if missing and emptied if anything was put in it, so a hook placed
 * there (the folder sits under the agents' temp folder) never runs either. Returns `dir`.
 */
export function ensureNoHooksDir(dir: string): string {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  } else if (readdirSync(dir).length > 0) {
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

/** The `-c` arguments that turn the repository's hooks off, or none. */
export function noHooksArgs(noHooksDir: string | undefined): string[] {
  return noHooksDir === undefined ? [] : ["-c", `core.hooksPath=${noHooksDir}`];
}

function runGit(args: readonly string[], options: GitOptions): Promise<GitResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      [...noHooksArgs(options.noHooksDir), ...args],
      {
        cwd: options.cwd,
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
        windowsHide: true,
        env: {
          ...process.env,
          ...FACTORY_GIT_IDENTITY,
          GIT_TERMINAL_PROMPT: "0",
          LC_ALL: "C",
          ...options.env,
        },
      },
      (error, stdout, stderr) => {
        if (!error) {
          resolvePromise({ stdout, stderr, exitCode: 0 });
          return;
        }
        const code = (error as { code?: unknown }).code;
        if (typeof code !== "number") {
          reject(error);
          return;
        }
        resolvePromise({ stdout, stderr, exitCode: code });
      },
    );
  });
}

/**
 * Runs `git` with `execFile` (never a shell). The fixed identity is set so commits never depend
 * on the Operator's global config, prompts are disabled, and output is decoded as UTF-8. A failure
 * caused by another git process's lock file is retried with a short backoff. With `noHooksDir`
 * the repository's hooks are off.
 */
export async function git(args: readonly string[], options: GitOptions): Promise<GitResult> {
  for (let attempt = 0; ; attempt++) {
    const result = await runGit(args, options);
    if (result.exitCode === 0) return result;
    const delay = GIT_LOCK_RETRY_DELAYS_MS[attempt];
    if (delay !== undefined && isGitLockError(result.stderr)) {
      await new Promise((resolve) => setTimeout(resolve, delay));
      continue;
    }
    if (options.allowFailure) return result;
    throw new GitError(args, result.exitCode, result.stderr, { ...process.env, ...options.env });
  }
}

/** Runs git and returns trimmed stdout. Throws `GitError` on a non-zero exit. */
export async function gitOut(args: readonly string[], options: GitOptions): Promise<string> {
  return (await git(args, options)).stdout.trim();
}
