import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Notifier } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { FakeAgentRunner } from "../src/fake/fake-agent-runner.js";
import { CompositeNotifier, FileNotifier } from "../src/fs/file-notifier.js";
import {
  follow,
  lastLine,
  pruneTaskLogs,
  rotateIfLarge,
  rotateInPlace,
  tailLines,
} from "../src/fs/log-files.js";
import { makeScrubber, scrub } from "../src/git/scrub.js";

const temp = () => mkdtempSync(join(tmpdir(), "apptoria-runner-files-"));

describe("FileNotifier (N1)", () => {
  it("appends one JSON line per notice, creating the folder", async () => {
    const path = join(temp(), "runner", "notices.jsonl");
    const notifier = new FileNotifier(path, () => new Date("2026-12-07T09:00:00.000Z"));
    await notifier.notify({ taskId: "T-0001", level: "info", message: "T-0001 is risk" });
    await notifier.notify({ taskId: "T-0002", level: "blocked", message: "Budget reached" });
    const lines = readFileSync(path, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toEqual([
      {
        at: "2026-12-07T09:00:00.000Z",
        taskId: "T-0001",
        level: "info",
        message: "T-0001 is risk",
      },
      {
        at: "2026-12-07T09:00:00.000Z",
        taskId: "T-0002",
        level: "blocked",
        message: "Budget reached",
      },
    ]);
  });

  it("CompositeNotifier sends to every notifier and survives one failing", async () => {
    const seen: string[] = [];
    const ok: Notifier = { notify: async (n) => void seen.push(n.message) };
    const broken: Notifier = {
      notify: async () => {
        throw new Error("disk full");
      },
    };
    await new CompositeNotifier([broken, ok]).notify({
      taskId: "T-1",
      level: "warn",
      message: "m",
    });
    expect(seen).toEqual(["m"]);
    await expect(
      new CompositeNotifier([broken]).notify({ taskId: "T-1", level: "warn", message: "m" }),
    ).rejects.toThrow("disk full");
  });
});

describe("log files (N1)", () => {
  it("rotates a log over the limit and keeps three old files", () => {
    const path = join(temp(), "runner.log");
    expect(rotateIfLarge(path, 10)).toBe(false);
    for (let i = 1; i <= 5; i++) {
      writeFileSync(path, `generation ${i} with more than ten bytes\n`);
      expect(rotateIfLarge(path, 10)).toBe(true);
    }
    expect(existsSync(path)).toBe(false);
    expect(readFileSync(`${path}.1`, "utf8")).toContain("generation 5");
    expect(readFileSync(`${path}.3`, "utf8")).toContain("generation 3");
    expect(existsSync(`${path}.4`)).toBe(false);
    writeFileSync(path, "small\n");
    expect(rotateIfLarge(path, 10)).toBe(false);
  });

  it("rotates in place a log that a process still appends to", () => {
    const path = join(temp(), "runner.log");
    expect(rotateInPlace(path, 10)).toBe(false);
    const fd = openSync(path, "a");
    try {
      writeSync(fd, "the first generation, over ten bytes\n");
      expect(rotateInPlace(path, 10)).toBe(true);
      expect(readFileSync(path, "utf8")).toBe("");
      // The open append handle keeps writing to the log itself, from its start.
      writeSync(fd, "after\n");
      expect(readFileSync(path, "utf8")).toBe("after\n");
      expect(readFileSync(`${path}.1`, "utf8")).toContain("the first generation");
      writeSync(fd, "the second generation, over ten bytes\n");
      expect(rotateInPlace(path, 10)).toBe(true);
      expect(readFileSync(`${path}.1`, "utf8")).toContain("the second generation");
      expect(readFileSync(`${path}.2`, "utf8")).toContain("the first generation");
    } finally {
      closeSync(fd);
    }
  });

  it("deletes task logs of finished tasks older than the age, and nothing else", async () => {
    const dir = join(temp(), "tasks");
    mkdirSync(dir);
    const now = new Date("2026-12-07T09:00:00.000Z");
    const old = new Date(now.getTime() - 31 * 24 * 3600_000);
    for (const name of ["T-0001.log", "T-0002.log", "T-0003.log", "notes.txt"]) {
      writeFileSync(join(dir, name), "x\n");
      if (name !== "T-0003.log") utimesSync(join(dir, name), old, old);
    }
    // T-0001 is done, T-0002 still waits, T-0003 is done but recent.
    const finished = new Set(["T-0001", "T-0003"]);
    const deleted = await pruneTaskLogs(dir, async (id) => finished.has(id), { now });
    expect(deleted).toEqual(["T-0001"]);
    expect(existsSync(join(dir, "T-0001.log"))).toBe(false);
    expect(existsSync(join(dir, "T-0002.log"))).toBe(true);
    expect(existsSync(join(dir, "T-0003.log"))).toBe(true);
    expect(existsSync(join(dir, "notes.txt"))).toBe(true);
    expect(await pruneTaskLogs(join(dir, "missing"), async () => true, { now })).toEqual([]);
  });

  it("tails the last lines and finds the last non-empty line", async () => {
    const path = join(temp(), "task.log");
    expect(await tailLines(path, 5)).toEqual([]);
    expect(await lastLine(path)).toBeUndefined();
    writeFileSync(path, "one\r\ntwo\nthree\n\n");
    expect(await tailLines(path, 2)).toEqual(["two", "three"]);
    expect(await tailLines(path, 10)).toEqual(["one", "two", "three"]);
    expect(await lastLine(path)).toBe("three");
  });

  it("tails a large file from its end", async () => {
    const path = join(temp(), "big.log");
    writeFileSync(path, `${"x".repeat(300 * 1024)}\nlast line\n`);
    expect(await tailLines(path, 1)).toEqual(["last line"]);
  });

  it("follows what is appended until aborted", async () => {
    const path = join(temp(), "follow.log");
    writeFileSync(path, "before\n");
    const controller = new AbortController();
    let text = "";
    const done = follow(
      path,
      (t) => {
        text += t;
        if (text.includes("after")) controller.abort();
      },
      { signal: controller.signal, intervalMs: 20 },
    );
    await new Promise((r) => setTimeout(r, 50));
    appendFileSync(path, "after\n");
    await done;
    expect(text).toBe("after\n");
  });
});

describe("scrub (design 12)", () => {
  const env = {
    ANTHROPIC_API_KEY: "sk-ant-api03-secretvalue",
    GITHUB_TOKEN: "ghp_abcdefghijklmnop",
    SHORT_TOKEN: "abc",
    PATH: "/usr/bin",
  };

  it("masks key and token values and their base64 header forms", () => {
    const basic = Buffer.from("x-access-token:ghp_abcdefghijklmnop").toString("base64");
    const raw = Buffer.from("sk-ant-api03-secretvalue").toString("base64");
    const out = scrub(
      `key sk-ant-api03-secretvalue token ghp_abcdefghijklmnop auth Basic ${basic} b ${raw} abc /usr/bin`,
      env,
    );
    expect(out).toBe("key *** token *** auth Basic *** b *** abc /usr/bin");
  });

  it("masks credentials in URLs", () => {
    const clean = makeScrubber({});
    expect(clean("push to https://user:pa55@github.com/acme/app.git failed")).toBe(
      "push to https://***@github.com/acme/app.git failed",
    );
    expect(clean("https://github.com/acme/app.git")).toBe("https://github.com/acme/app.git");
  });
});

describe("fake builder delayMs", () => {
  it("accepts a delay and rejects a bad one", () => {
    expect(() =>
      FakeAgentRunner.fromScript({ builder: [{ files: {}, delayMs: 10 }] }),
    ).not.toThrow();
    expect(() => FakeAgentRunner.fromScript({ builder: [{ files: {}, delayMs: -1 }] })).toThrow(
      "builder[0].delayMs must be a number of milliseconds",
    );
  });
});

describe("fake builder append", () => {
  it("appends a line per task with its id and rejects a bad value", async () => {
    expect(() =>
      FakeAgentRunner.fromScript({ builder: [{ files: {}, append: { a: 1 } }] }),
    ).toThrow("builder[0].append[a] must be a string");
    const dir = mkdtempSync(join(tmpdir(), "apptoria-fake-append-"));
    try {
      writeFileSync(join(dir, "notes.md"), "# Notes\n");
      const step = { files: {}, append: { "notes.md": "- from {{taskId}}\n", "new/x.txt": "x\n" } };
      const runner = FakeAgentRunner.fromScript({ builder: [step, step] });
      const request = (taskId: string) =>
        ({ machine: "builder", taskId, cwd: dir }) as unknown as Parameters<typeof runner.run>[0];
      await runner.run(request("T-0001"));
      await runner.run(request("T-0002"));
      expect(readFileSync(join(dir, "notes.md"), "utf8")).toBe(
        "# Notes\n- from T-0001\n- from T-0002\n",
      );
      expect(readFileSync(join(dir, "new", "x.txt"), "utf8")).toBe("x\nx\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("fake builder toolCalls", () => {
  it("accepts tool calls and rejects a malformed list", () => {
    expect(() =>
      FakeAgentRunner.fromScript({
        builder: [{ files: {}, toolCalls: [{ tool: "Bash", input: { command: "git push" } }] }],
      }),
    ).not.toThrow();
    expect(() =>
      FakeAgentRunner.fromScript({ builder: [{ files: {}, toolCalls: [{ input: {} }] }] }),
    ).toThrow("builder[0].toolCalls must be a list");
  });

  it("runs the calls through the guard and reports the denials", async () => {
    const runner = FakeAgentRunner.fromScript({
      builder: [
        {
          files: {},
          toolCalls: [
            { tool: "Bash", input: { command: "git push origin main" } },
            { tool: "Read", input: { file_path: "README.md" } },
          ],
        },
      ],
    });
    const result = await runner.run({
      machine: "builder",
      cwd: process.cwd(),
      guard: async ({ tool }: { tool: string }) =>
        tool === "Bash"
          ? { decision: "deny" as const, ruleId: "B9", reason: "no push" }
          : { decision: "allow" as const },
    } as unknown as Parameters<typeof runner.run>[0]);
    expect(result.deniedToolCalls).toEqual([
      { tool: "Bash", ruleId: "B9", reason: "no push", input: { command: "git push origin main" } },
    ]);
  });
});
