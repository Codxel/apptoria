import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactEntrySchema } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsRunLog, parseLockHolder } from "../src/fs/fs-run-log.js";

const ref = { tenantId: "local", taskId: "T-0001" };
const now = () => new Date(Date.UTC(2026, 11, 6, 12, 0, 0));

describe("FsRunLog", () => {
  let runsDir: string;
  let log: FsRunLog;

  beforeEach(() => {
    runsDir = mkdtempSync(join(tmpdir(), "apptoria-runs-"));
    log = new FsRunLog({ runsDir, now });
  });

  afterEach(() => {
    rmSync(runsDir, { recursive: true, force: true });
  });

  it("writes JSON atomically and reads it back", async () => {
    await log.writeJson(ref, "00-analysis/round-1/analysis.json", { a: 1 }, "internal");
    expect(await log.readJson(ref, "00-analysis/round-1/analysis.json")).toEqual({ a: 1 });
    expect(existsSync(join(runsDir, "T-0001", "00-analysis", "round-1", "analysis.json"))).toBe(
      true,
    );
    await log.writeJson(ref, "00-analysis/round-1/analysis.json", { a: 2 }, "internal");
    expect(await log.readJson(ref, "00-analysis/round-1/analysis.json")).toEqual({ a: 2 });
    expect(await log.list(ref, "00-analysis/")).toEqual(["00-analysis/round-1/analysis.json"]);
  });

  it("returns undefined for missing files", async () => {
    expect(await log.readJson(ref, "run.json")).toBeUndefined();
    expect(await log.readText(ref, "plan.md")).toBeUndefined();
  });

  it("appends a manifest entry with audience, sha256, and size", async () => {
    await log.writeText(ref, "00-analysis/plan.md", "# Plan\n", "client");
    await log.writeJson(ref, "task.json", { id: "T-0001" }, "internal");
    const lines = readFileSync(join(runsDir, "T-0001", "manifest.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => ArtifactEntrySchema.parse(JSON.parse(l)));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toEqual({
      path: "00-analysis/plan.md",
      audience: "client",
      sha256: createHash("sha256").update("# Plan\n").digest("hex"),
      bytes: 7,
      createdAt: "2026-12-06T12:00:00.000Z",
    });
    expect(lines[1]?.audience).toBe("internal");
    expect(lines[1]?.path).toBe("task.json");
  });

  it("appends lines without touching the manifest", async () => {
    await log.appendLine(ref, "events.jsonl", '{"n":1}');
    await log.appendLine(ref, "events.jsonl", '{"n":2}');
    expect(await log.readText(ref, "events.jsonl")).toBe('{"n":1}\n{"n":2}\n');
    expect(existsSync(join(runsDir, "T-0001", "manifest.jsonl"))).toBe(false);
    await expect(log.appendLine(ref, "events.jsonl", "a\nb")).rejects.toThrow();
  });

  it("lists relative paths with forward slashes under a prefix", async () => {
    await log.writeJson(ref, "02-build/I1-a1/meta.json", {}, "internal");
    await log.writeJson(ref, "02-build/I1-a2/meta.json", {}, "internal");
    await log.writeJson(ref, "intake/meta.json", {}, "internal");
    await log.appendLine(ref, "events.jsonl", "{}");
    expect(await log.list(ref, "02-build/")).toEqual([
      "02-build/I1-a1/meta.json",
      "02-build/I1-a2/meta.json",
    ]);
    expect(await log.list(ref, "02-build/I1-a2")).toEqual(["02-build/I1-a2/meta.json"]);
    expect(await log.list(ref, "")).toEqual([
      "02-build/I1-a1/meta.json",
      "02-build/I1-a2/meta.json",
      "events.jsonl",
      "intake/meta.json",
      "manifest.jsonl",
    ]);
    expect(await log.list(ref, "03-verify/")).toEqual([]);
    expect(await log.list({ tenantId: "local", taskId: "T-0009" }, "")).toEqual([]);
  });

  it("rejects paths that escape the run folder", async () => {
    await expect(log.writeText(ref, "../T-0002/x.md", "x", "internal")).rejects.toThrow(/escapes/);
    await expect(log.writeText(ref, join(runsDir, "x.md"), "x", "internal")).rejects.toThrow();
    await expect(log.readText(ref, "a/../../x")).rejects.toThrow(/escapes/);
    await expect(log.appendLine(ref, "..", "x")).rejects.toThrow();
    await expect(log.writeText(ref, "manifest.jsonl", "x", "internal")).rejects.toThrow();
    await expect(
      log.writeText({ tenantId: "local", taskId: ".." }, "x.md", "x", "internal"),
    ).rejects.toThrow();
  });

  it("acquires the lock once and releases it", async () => {
    const lock = await log.acquireLock(ref);
    expect(lock).toBeDefined();
    const holder = JSON.parse(readFileSync(join(runsDir, "T-0001", ".lock"), "utf8"));
    expect(holder.pid).toBe(process.pid);
    expect(Date.now() - Date.parse(holder.createdAt)).toBeLessThan(60_000);
    expect(await log.acquireLock(ref)).toBeUndefined();
    await lock?.release();
    const again = await log.acquireLock(ref);
    expect(again).toBeDefined();
    await again?.release();
    expect(existsSync(join(runsDir, "T-0001", ".lock"))).toBe(false);
  });

  it("replaces a stale lock whose pid is not alive", async () => {
    mkdirSync(join(runsDir, "T-0001"), { recursive: true });
    // A pid this large is far above any real pid limit, so it is never alive.
    writeFileSync(join(runsDir, "T-0001", ".lock"), "2147483646");
    const lock = await log.acquireLock(ref);
    expect(lock).toBeDefined();
    expect(JSON.parse(readFileSync(join(runsDir, "T-0001", ".lock"), "utf8")).pid).toBe(
      process.pid,
    );
    await lock?.release();
  });

  it("treats a lock created before this boot as stale, even with a live pid (L1)", async () => {
    mkdirSync(join(runsDir, "T-0001"), { recursive: true });
    const lockPath = join(runsDir, "T-0001", ".lock");
    // The pid is alive (this process), but the lock is older than any boot of this machine.
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: "2000-01-01T00:00:00Z" }),
    );
    const lock = await log.acquireLock(ref);
    expect(lock).toBeDefined();
    await lock?.release();
  });

  it("keeps a lock with a live pid created after boot, in both file formats (L1)", async () => {
    mkdirSync(join(runsDir, "T-0001"), { recursive: true });
    const lockPath = join(runsDir, "T-0001", ".lock");
    writeFileSync(
      lockPath,
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() }),
    );
    expect(await log.acquireLock(ref)).toBeUndefined();
    // A bare number from an older build still parses and still holds while the pid lives.
    writeFileSync(lockPath, String(process.pid));
    expect(await log.acquireLock(ref)).toBeUndefined();
    writeFileSync(lockPath, "2147483646\n");
    const lock = await log.acquireLock(ref);
    expect(lock).toBeDefined();
    await lock?.release();
  });

  it("parses lock files", () => {
    expect(parseLockHolder("1234")).toEqual({ pid: 1234 });
    expect(parseLockHolder('{"pid":5,"createdAt":"2026-12-07T00:00:00.000Z"}')).toEqual({
      pid: 5,
      createdAt: "2026-12-07T00:00:00.000Z",
    });
    expect(parseLockHolder('{"pid":5}')).toEqual({ pid: 5 });
    expect(parseLockHolder("")).toBeUndefined();
    expect(parseLockHolder('{"pid":"x"}')).toBeUndefined();
    expect(parseLockHolder("{")).toBeUndefined();
  });

  it("writes bytes atomically and records them in the manifest", async () => {
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 255]);
    await log.writeBytes(ref, "04-review/round-1/screenshots/home-desktop.png", png, "internal");
    const abs = join(runsDir, "T-0001", "04-review", "round-1", "screenshots", "home-desktop.png");
    expect(new Uint8Array(readFileSync(abs))).toEqual(png);
    const manifest = readFileSync(join(runsDir, "T-0001", "manifest.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => ArtifactEntrySchema.parse(JSON.parse(l)));
    expect(manifest.at(-1)).toMatchObject({
      path: "04-review/round-1/screenshots/home-desktop.png",
      audience: "internal",
      bytes: 6,
      sha256: createHash("sha256").update(png).digest("hex"),
    });
    await expect(log.writeBytes(ref, "../escape.png", png, "internal")).rejects.toThrow(/escapes/);
    await expect(log.writeBytes(ref, "manifest.jsonl", png, "internal")).rejects.toThrow(/managed/);
  });

  it("gives the absolute local folder of a prefix and creates it", async () => {
    const dir = await log.localDir(ref, "04-review/round-1/screenshots/");
    expect(dir).toBe(join(runsDir, "T-0001", "04-review", "round-1", "screenshots"));
    expect(existsSync(dir as string)).toBe(true);
    expect(await log.localDir(ref, "")).toBe(join(runsDir, "T-0001"));
    await expect(log.localDir(ref, "../other")).rejects.toThrow(/escapes/);
  });
});
