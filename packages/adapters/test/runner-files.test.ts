import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Notifier } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { FakeAgentRunner } from "../src/fake/fake-agent-runner.js";
import { CompositeNotifier, FileNotifier } from "../src/fs/file-notifier.js";
import { follow, lastLine, rotateIfLarge, tailLines } from "../src/fs/log-files.js";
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
