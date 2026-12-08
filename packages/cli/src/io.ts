import { homedir } from "node:os";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";

/** The factory folder (the clone, or `/app` in the image): three levels up from this file. */
export const FACTORY_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

/** Everything the CLI touches outside itself, injectable for tests. */
export type Io = {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  /** The user's home folder, used only to expand a `~` in a setting. */
  homeDir: string;
  /** The factory folder. Default data locations live inside it. */
  factoryRoot: string;
  /** Variables that came from the `.env` file, for `status` (never their values). */
  envFromFile?: ReadonlySet<string>;
  /** Input for questionnaires and plan review. Default `process.stdin`. */
  stdin?: NodeJS.ReadableStream;
  /** Whether `stdin` is an interactive terminal. Default `process.stdin.isTTY`. */
  isTTY?: boolean;
  /** The working folder, for `apptoria gate` run by a git hook. Default `process.cwd()`. */
  cwd?: string;
  /** Raw output for prompts. Defaults to a stream that forwards whole lines to `out`. */
  stdout?: NodeJS.WritableStream;
};

export const defaultIo: Io = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
  homeDir: homedir(),
  factoryRoot: FACTORY_ROOT,
  stdin: process.stdin,
  isTTY: Boolean(process.stdin.isTTY),
  stdout: process.stdout,
};

/** A writable stream that calls `out` once per complete line. */
export function lineWriter(out: (line: string) => void): NodeJS.WritableStream {
  let pending = "";
  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) out(line.replace(/\r$/, ""));
      callback();
    },
    final(callback) {
      if (pending) out(pending);
      pending = "";
      callback();
    },
  });
}
