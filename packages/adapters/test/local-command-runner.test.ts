import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  LocalCommandRunner,
  MAX_OUTPUT_BYTES,
  scrubbedEnv,
} from "../src/process/local-command-runner.js";

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

describe("LocalCommandRunner", () => {
  let dir: string;
  const runner = new LocalCommandRunner();
  const script = (name: string, code: string) => {
    const path = join(dir, name);
    writeFileSync(path, code);
    return `node "${path}"`;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "apptoria-cmd-"));
  });

  afterEach(() => {
    // On Windows a killed process tree can hold the folder for a moment after the kill returns.
    // The kill test checks every process it started is gone; a handle that Windows itself keeps
    // on the folder a little longer (seen on CI after both pids were gone) must not fail it, so
    // there the folder is left in the temp dir instead.
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
    } catch (error) {
      if (process.platform !== "win32" || (error as { code?: string }).code !== "EBUSY")
        throw error;
    }
  });

  it("captures stdout and stderr with the exit code in the given cwd", async () => {
    const cmd = script(
      "out.mjs",
      "console.log('out ' + process.cwd()); console.error('err'); process.exit(3);",
    );
    const result = await runner.run({ cwd: dir, command: cmd, timeoutMs: 20_000 });
    expect(result.exitCode).toBe(3);
    expect(result.timedOut).toBe(false);
    expect(result.output).toContain("out ");
    expect(result.output).toContain("err");
    expect(result.durationMs).toBeGreaterThanOrEqual(0);
  });

  it("passes a scrubbed environment and never ANTHROPIC variables", async () => {
    process.env.ANTHROPIC_API_KEY_TEST_ONLY = "sk-should-not-leak";
    process.env.APPTORIA_SECRET_TEST_ONLY = "nope";
    try {
      const cmd = script(
        "env.mjs",
        "console.log(JSON.stringify(Object.keys(process.env).filter(k => /ANTHROPIC|APPTORIA|EXTRA_VAR/i.test(k)))); console.log('extra=' + process.env.EXTRA_VAR);",
      );
      const result = await runner.run({
        cwd: dir,
        command: cmd,
        timeoutMs: 20_000,
        env: { EXTRA_VAR: "yes", ANTHROPIC_BASE_URL: "http://x" },
      });
      expect(result.exitCode).toBe(0);
      expect(result.output).toContain('["EXTRA_VAR"]');
      expect(result.output).toContain("extra=yes");
      expect(result.output).not.toContain("sk-should-not-leak");
    } finally {
      delete process.env.ANTHROPIC_API_KEY_TEST_ONLY;
      delete process.env.APPTORIA_SECRET_TEST_ONLY;
    }
  });

  it("scrubbedEnv keeps only the allowlist", () => {
    const env = scrubbedEnv(
      {
        PATH: "/bin",
        CI: "1",
        ANTHROPIC_API_KEY: "k",
        AWS_SECRET_ACCESS_KEY: "s",
        LANG: undefined,
      },
      { anthropic_api_key: "k2", NODE_ENV: "test" },
    );
    expect(env).toEqual({ PATH: "/bin", CI: "1", NODE_ENV: "test" });
  });

  it("caps output at 1 MB", async () => {
    const cmd = script(
      "big.mjs",
      "const line = 'x'.repeat(1023) + '\\n'; for (let i = 0; i < 1500; i++) process.stdout.write(line);",
    );
    const result = await runner.run({ cwd: dir, command: cmd, timeoutMs: 20_000 });
    expect(result.exitCode).toBe(0);
    expect(result.output.length).toBeLessThan(MAX_OUTPUT_BYTES + 100);
    expect(result.output.length).toBeGreaterThanOrEqual(MAX_OUTPUT_BYTES);
    expect(result.output).toContain("[output truncated at 1 MB]");
  });

  it("kills the whole process tree on timeout", async () => {
    const pidFile = join(dir, "grandchild.pid");
    const sleeperPidFile = join(dir, "sleeper.pid");
    const grandchild = script(
      "sleep.mjs",
      [
        "import { writeFileSync } from 'node:fs';",
        `writeFileSync(${JSON.stringify(sleeperPidFile)}, String(process.pid));`,
        "setTimeout(() => {}, 60000);",
      ].join("\n"),
    );
    const cmd = script(
      "parent.mjs",
      [
        "import { spawn } from 'node:child_process';",
        "import { writeFileSync } from 'node:fs';",
        `const c = spawn(${JSON.stringify(grandchild)}, { shell: true, stdio: 'ignore' });`,
        `writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));`,
        "console.log('started');",
        "setTimeout(() => {}, 60000);",
      ].join("\n"),
    );
    const result = await runner.run({ cwd: dir, command: cmd, timeoutMs: 1500 });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(result.output).toContain("started");
    // The shell that started the sleeper and the sleeper itself (a node process) must both end.
    const pids = [pidFile, sleeperPidFile].map((f) => Number(readFileSync(f, "utf8")));
    let gone = false;
    for (let i = 0; i < 50 && !gone; i++) {
      gone = pids.every((pid) => !alive(pid));
      if (!gone) await new Promise((r) => setTimeout(r, 100));
    }
    expect(gone).toBe(true);
  }, 20_000);
});
