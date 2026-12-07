import { execFile } from "node:child_process";

export type GitResult = { stdout: string; stderr: string; exitCode: number };

export type GitOptions = {
  cwd: string;
  /** Extra environment, merged over the fixed identity. */
  env?: Record<string, string>;
  /** Resolve with the exit code instead of throwing on a non-zero exit. */
  allowFailure?: boolean;
};

/** Identity used for commits the factory itself makes (the builder sets its own via env). */
export const FACTORY_GIT_IDENTITY: Readonly<Record<string, string>> = {
  GIT_AUTHOR_NAME: "ApptorIA Factory",
  GIT_AUTHOR_EMAIL: "factory@apptoria.local",
  GIT_COMMITTER_NAME: "ApptorIA Factory",
  GIT_COMMITTER_EMAIL: "factory@apptoria.local",
};

export class GitError extends Error {
  constructor(
    readonly args: readonly string[],
    readonly exitCode: number,
    readonly stderr: string,
  ) {
    super(`git ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}`);
    this.name = "GitError";
  }
}

/**
 * Runs `git` with `execFile` (never a shell). The fixed identity is set so commits never depend
 * on the Operator's global config, prompts are disabled, and output is decoded as UTF-8.
 */
export function git(args: readonly string[], options: GitOptions): Promise<GitResult> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      [...args],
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
        if (options.allowFailure) {
          resolvePromise({ stdout, stderr, exitCode: code });
          return;
        }
        reject(new GitError(args, code, stderr));
      },
    );
  });
}

/** Runs git and returns trimmed stdout. Throws `GitError` on a non-zero exit. */
export async function gitOut(args: readonly string[], options: GitOptions): Promise<string> {
  return (await git(args, options)).stdout.trim();
}
