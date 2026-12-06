import { homedir } from "node:os";
import { Writable } from "node:stream";

/** Everything the CLI touches outside itself, injectable for tests. */
export type Io = {
  out: (line: string) => void;
  err: (line: string) => void;
  env: Record<string, string | undefined>;
  homeDir: string;
  /** Input for questionnaires and plan review. Default `process.stdin`. */
  stdin?: NodeJS.ReadableStream;
  /** Whether `stdin` is an interactive terminal. Default `process.stdin.isTTY`. */
  isTTY?: boolean;
  /** Raw output for prompts. Defaults to a stream that forwards whole lines to `out`. */
  stdout?: NodeJS.WritableStream;
};

export const defaultIo: Io = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
  env: process.env,
  homeDir: homedir(),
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
