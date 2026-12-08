import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { listBackups } from "@apptoria/adapters";
import { Housekeeping } from "@apptoria/orchestrator";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BACKUP_WARN_AGE_MS, dailyBackupJob, lastBackupLine } from "../src/backup-command.js";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

const EXAMPLE_SCRIPT = fileURLToPath(
  new URL("../../../examples/fake-run/script.json", import.meta.url),
);

const MACHINES = [
  "normalizer",
  "supervisor",
  "builder",
  "previewNote",
  "securityReviewer",
  "uxReviewer",
  "uiReviewer",
  "codeReviewer",
  "approver",
  "riskClassifier",
  "brainWriter",
];

const CONFIG = {
  machines: Object.fromEntries(
    MACHINES.map((m) => [m, { provider: "anthropic", model: "claude-opus-5-5", maxBudgetUsd: 1 }]),
  ),
  limits: {
    taskBudgetUsd: 10,
    maxConcurrentTasks: 3,
    maxCiAttempts: 3,
    maxApprovalRounds: 3,
    maxTaskDurationMinutes: 300,
    answerReminderDays: 7,
    answerBlockDays: 14,
  },
  backup: { keep: 2 },
};

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const HOUR_MS = 3600_000;

describe("apptoria backup and restore (B1, B3)", { timeout: 120_000 }, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-cli-backup-"));
    repo = join(base, "demo-app");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ name: "demo-app", private: true, scripts: { test: "node --test" } }),
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "chore: init");
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(CONFIG)};\n`);
    env = {
      APPTORIA_HOME: join(base, "home"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      APPTORIA_FAKE_SCRIPT: EXAMPLE_SCRIPT,
    };
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  function io(options: { tty?: boolean; input?: string; extra?: Record<string, string> } = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const stdin = new PassThrough();
    stdin.end(options.input ?? "");
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ...env, ...options.extra },
      homeDir: base,
      factoryRoot: base,
      stdin,
      isTTY: options.tty ?? false,
    };
    return { out, err, io: value, text: () => [...out, ...err].join("\n") };
  }

  let backupId: string;

  it("status says there is no backup yet; a parked task is backed up", async () => {
    const parked = io();
    expect(
      await run(["task", "add a health endpoint", "--repo", repo, "--no-input"], parked.io),
    ).toBe(0);
    expect(parked.text()).toContain("T-0001 is awaiting_answers");
    const before = io();
    expect(await run(["status"], before.io)).toBe(0);
    expect(before.text()).toContain("Last backup: none yet. Take one with: apptoria backup");

    const c = io();
    expect(await run(["backup"], c.io)).toBe(0);
    expect(c.text()).toMatch(
      /Backup \d{8}-\d{6}Z complete: database .*, \d+ run file\(s\), 1 of 1 product\(s\) bundled\./,
    );
    const backups = await listBackups(join(env.APPTORIA_HOME as string, "backups"));
    expect(backups).toHaveLength(1);
    backupId = backups[0]?.id as string;
    expect(backups[0]?.manifest?.trigger).toBe("manual");

    const after = io();
    expect(await run(["status"], after.io)).toBe(0);
    expect(after.text()).toMatch(/Last backup: \d{4}-\d\d-\d\d \d\d:\d\d \(complete\)/);
  });

  it("lists and verifies backups", async () => {
    const list = io();
    expect(await run(["backup", "--list"], list.io)).toBe(0);
    expect(list.text()).toContain(backupId);
    expect(list.text()).toContain("complete");
    const verify = io();
    expect(await run(["backup", "--verify", backupId], verify.io)).toBe(0);
    expect(verify.text()).toContain(`Backup ${backupId} is intact (complete).`);
    const missing = io();
    expect(await run(["backup", "--verify", "20000101-000000Z"], missing.io)).toBe(1);
    expect(missing.text()).toContain("failed verification");
  });

  it("restores into an empty folder; status and a fake-engine resume work against it", async () => {
    const into = join(base, "restored");
    const c = io();
    expect(await run(["backup", "restore", backupId, "--into", into], c.io)).toBe(0);
    expect(c.text()).toContain(`Restored backup ${backupId} into ${into}`);
    expect(c.text()).toContain(`demo-app: ${join(into, "projects", "demo-app")}`);
    expect(c.text()).toContain("Point APPTORIA_HOME at");

    const restoredEnv = { APPTORIA_HOME: into };
    const status = io({ extra: restoredEnv });
    expect(await run(["status"], status.io)).toBe(0);
    expect(status.text()).toContain("T-0001");
    expect(status.text()).toContain("awaiting_answers");

    const resumed = io({ tty: true, input: "\n\n", extra: restoredEnv });
    expect(await run(["resume", "T-0001", "--foreground"], resumed.io)).toBe(0);
    expect(resumed.text()).toContain("T-0001 is human_review: Risk medium: ");
    const copy = join(into, "projects", "demo-app");
    expect(git(copy, "log", "--format=%s", "main..factory/T-0001-add-a-health-endpoint")).toBe(
      "feat(T-0001): add a health endpoint",
    );
    // The original product was not touched: its task branch (made before the backup) has no commit.
    expect(git(repo, "log", "--format=%s", "main..factory/T-0001-add-a-health-endpoint")).toBe("");
  });

  it("refuses a folder that is not empty and the live data folder", async () => {
    const busy = join(base, "busy");
    mkdirSync(busy);
    writeFileSync(join(busy, "keep.txt"), "x");
    const c = io();
    expect(await run(["backup", "restore", backupId, "--into", busy], c.io)).toBe(1);
    expect(c.text()).toContain("is not an empty folder");
    const live = io();
    expect(
      await run(["backup", "restore", backupId, "--into", env.APPTORIA_HOME as string], live.io),
    ).toBe(1);
    expect(live.text()).toContain("never goes in place");
    const usage = io();
    expect(await run(["backup", "restore", backupId], usage.io)).toBe(1);
  });

  it("a missing target gives exit 2, a complete local backup, and a warn notice", async () => {
    const c = io();
    expect(await run(["backup", "--to", join(base, "unplugged")], c.io)).toBe(2);
    expect(c.text()).toContain("complete locally, but the off-machine copy failed");
    const notices = readFileSync(
      join(env.APPTORIA_HOME as string, "runner", "notices.jsonl"),
      "utf8",
    );
    expect(notices).toContain('"level":"warn"');
    expect(notices).toContain("off-machine copy failed");

    const target = join(base, "offsite");
    mkdirSync(target);
    const mirrored = io({ extra: { APPTORIA_BACKUP_DIR: target } });
    expect(await run(["backup"], mirrored.io)).toBe(0);
    expect(mirrored.text()).toContain(`Copied to ${target}`);
    // keep: 2 in the config: the oldest local backup went away.
    expect(mirrored.text()).toContain("Removed old local backups");
    expect((await listBackups(join(env.APPTORIA_HOME as string, "backups"))).length).toBe(2);
    expect((await listBackups(target)).length).toBe(1);
    const local = io({ extra: { APPTORIA_BACKUP_DIR: target } });
    expect(await run(["backup", "--no-mirror"], local.io)).toBe(0);
    expect(local.text()).not.toContain("Copied to");
    const both = io();
    expect(await run(["backup", "--to", target, "--no-mirror"], both.io)).toBe(1);
  });

  it("the Last backup line warns after 48 hours", async () => {
    const home = env.APPTORIA_HOME as string;
    const backupsDir = join(home, "backups");
    const newest = (await listBackups(backupsDir))[0]?.manifest?.finishedAt as string;
    const later = new Date(Date.parse(newest) + BACKUP_WARN_AGE_MS + 60_000);
    const line = await lastBackupLine({ backupsDir } as never, "corepack pnpm apptoria", later);
    expect(line).toContain("It is older than 48 hours: run corepack pnpm apptoria backup");
  });
});

describe("daily backup job (R8)", () => {
  it("is due with no backup, at most once an hour, and again 24 hours after the newest", async () => {
    const backupsDir = mkdtempSync(join(tmpdir(), "apptoria-daily-"));
    const notices: { level: string; message: string }[] = [];
    const results = [{ code: -1, output: "killed" }];
    let runs = 0;
    const job = dailyBackupJob({
      backupsDir,
      intervalHours: 24,
      run: async () => {
        runs++;
        return results.shift() ?? { code: 0, output: "Backup 20261207-031500Z complete\n" };
      },
      notifier: { notify: async (n) => void notices.push(n) },
    });
    const t0 = new Date("2026-12-07T03:00:00.000Z");
    expect(await job.isDue(t0, undefined)).toBe(true);
    // A crash is a warn notice.
    expect(await job.run()).toBe("killed");
    expect(notices).toEqual([
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("did not complete"),
      }),
    ]);
    // Failed: not retried within the hour, retried after it.
    expect(await job.isDue(new Date(t0.getTime() + HOUR_MS - 1), t0)).toBe(false);
    expect(await job.isDue(new Date(t0.getTime() + HOUR_MS), t0)).toBe(true);

    // A complete backup now exists: not due until 24 hours after it.
    const id = "20261207-040000Z";
    mkdirSync(join(backupsDir, id));
    writeFileSync(
      join(backupsDir, id, "manifest.json"),
      JSON.stringify(manifest(id, "2026-12-07T04:00:00.000Z")),
    );
    const at = Date.parse("2026-12-07T04:00:00.000Z");
    expect(await job.isDue(new Date(at + 23 * HOUR_MS), undefined)).toBe(false);
    expect(await job.isDue(new Date(at + 24 * HOUR_MS), undefined)).toBe(true);

    // Through the scheduler: never two at once.
    let now = new Date(at + 25 * HOUR_MS);
    const hk = new Housekeeping([job], { clock: { now: () => now } });
    expect(await hk.tick()).toBe("daily backup");
    expect(await hk.tick()).toBeUndefined();
    await hk.idle();
    now = new Date(now.getTime() + 10 * 60_000);
    expect(await hk.tick()).toBeUndefined();
    expect(runs).toBe(2);
    // A partial backup or a failed copy (exit 2) is noticed by the command, not twice by the job.
    results.push({ code: 2, output: "partial" });
    expect(await job.run()).toBe("partial");
    expect(notices).toHaveLength(1);
    rmSync(backupsDir, { recursive: true, force: true });
    expect(existsSync(backupsDir)).toBe(false);
  });
});

function manifest(id: string, finishedAt: string) {
  return {
    schemaVersion: 1,
    id,
    tenantId: "local",
    startedAt: finishedAt,
    finishedAt,
    build: "test",
    trigger: "daily",
    status: "complete",
    database: { file: "factory.db", bytes: 1, sha256: "x", schemaVersion: 3, integrity: "ok" },
    runs: { files: 0, bytes: 0, sha256: "x" },
    projects: [],
    liveTasks: [],
    excluded: [],
    problems: [],
  };
}
