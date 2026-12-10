import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRuntimeEnv } from "../src/env.js";

const ROOT = resolve("/src/apptoria");

describe("loadRuntimeEnv", () => {
  it("keeps every default inside the factory folder, never the user's home", () => {
    const homeDir = resolve("/home/op");
    const root = resolve("/src/apptoria");
    const data = join(root, ".apptoria");
    const env = loadRuntimeEnv({}, homeDir, root);
    expect(env).toEqual({
      home: data,
      dbPath: join(data, "factory.db"),
      runsDir: join(data, "runs"),
      projectsDir: join(data, "projects"),
      tenantId: "local",
      operator: "operator",
      worktreesDir: join(data, "worktrees"),
      agentConfigDir: join(data, "claude"),
      tempDir: join(data, "tmp"),
      fakeFallthrough: false,
      autoMergeOff: false,
      learningOff: false,
      previewsOff: false,
      notificationsOff: false,
      turnsOff: false,
      syncOff: false,
      browsersDir: join(data, "browsers"),
      runnerDir: join(data, "runner"),
      backupsDir: join(data, "backups"),
    });
  });

  it("reads every setting from environment variables", () => {
    const homeDir = resolve("/home/op");
    const data = resolve("/data");
    const work = resolve("/work");
    const config = resolve("/etc/apptoria/config.js");
    const env = loadRuntimeEnv(
      {
        APPTORIA_HOME: data,
        APPTORIA_DB_PATH: "~/db/f.db",
        APPTORIA_PROJECTS_DIR: work,
        APPTORIA_TENANT_ID: "acme",
        APPTORIA_OPERATOR: "ops",
        APPTORIA_CONFIG: config,
        APPTORIA_BACKUP_DIR: "~/backups",
      },
      homeDir,
      ROOT,
    );
    expect(env).toEqual({
      home: data,
      dbPath: join(homeDir, "db", "f.db"),
      runsDir: join(data, "runs"),
      projectsDir: work,
      tenantId: "acme",
      operator: "ops",
      configPath: config,
      worktreesDir: join(data, "worktrees"),
      agentConfigDir: join(data, "claude"),
      tempDir: join(data, "tmp"),
      fakeFallthrough: false,
      autoMergeOff: false,
      learningOff: false,
      previewsOff: false,
      notificationsOff: false,
      turnsOff: false,
      syncOff: false,
      browsersDir: join(data, "browsers"),
      runnerDir: join(data, "runner"),
      backupsDir: join(data, "backups"),
      backupTargetDir: join(homeDir, "backups"),
    });
  });

  it("reads the fall-through flag and the browser channel; browsers stay under home", () => {
    const env = loadRuntimeEnv(
      { APPTORIA_FAKE_FALLTHROUGH: "1", APPTORIA_BROWSER_CHANNEL: " msedge " },
      "/h",
      ROOT,
    );
    expect(env.fakeFallthrough).toBe(true);
    expect(env.browserChannel).toBe("msedge");
    expect(env.browsersDir).toBe(join(env.home, "browsers"));
    expect(loadRuntimeEnv({ APPTORIA_FAKE_FALLTHROUGH: "yes" }, "/h", ROOT).fakeFallthrough).toBe(
      false,
    );
    expect(loadRuntimeEnv({}, "/h", ROOT).browserChannel).toBeUndefined();
  });

  it("expands a Windows-style home prefix", () => {
    const homeDir = resolve("/home/op");
    expect(loadRuntimeEnv({ APPTORIA_HOME: "~\\factory" }, homeDir, ROOT).home).toBe(
      join(homeDir, "factory"),
    );
  });

  it("selects the fake runner and its script", () => {
    const homeDir = resolve("/home/op");
    const env = loadRuntimeEnv(
      {
        APPTORIA_AGENT_RUNNER: "fake",
        APPTORIA_FAKE_SCRIPT: "~/s.json",
        APPTORIA_BRAIN_DIR: "~/b",
      },
      homeDir,
      ROOT,
    );
    expect(env.agentRunner).toBe("fake");
    expect(env.fakeScriptPath).toBe(join(homeDir, "s.json"));
    expect(env.factoryBrainDir).toBe(join(homeDir, "b"));
  });

  it("keeps the engine override as typed and leaves it unset by default", () => {
    // Which names are valid is decided by the CLI composition (it knows the registered engines).
    expect(loadRuntimeEnv({ APPTORIA_AGENT_RUNNER: "claude" }, "/h", ROOT).agentRunner).toBe(
      "claude",
    );
    expect(loadRuntimeEnv({ APPTORIA_AGENT_RUNNER: " " }, "/h", ROOT).agentRunner).toBeUndefined();
    expect(loadRuntimeEnv({}, "/h", ROOT).agentRunner).toBeUndefined();
  });

  it("reads the daily spend cap override: a number, or 0 or off for none", () => {
    const cap = (value: string) =>
      loadRuntimeEnv({ APPTORIA_DAILY_BUDGET_USD: value }, "/h", ROOT).dailyBudgetUsd;
    expect(cap("12.5")).toBe(12.5);
    expect(cap("0")).toBe(0);
    expect(cap("OFF")).toBe(0);
    expect(loadRuntimeEnv({}, "/h", ROOT).dailyBudgetUsd).toBeUndefined();
    expect(() => cap("-3")).toThrow("APPTORIA_DAILY_BUDGET_USD must be a number of USD");
    expect(() => cap("lots")).toThrow("APPTORIA_DAILY_BUDGET_USD");
  });

  it("ignores blank values", () => {
    expect(loadRuntimeEnv({ APPTORIA_TENANT_ID: "  " }, "/h", ROOT).tenantId).toBe("local");
  });

  it("turns automatic merge off with APPTORIA_AUTO_MERGE 0, off, or false only (K6)", () => {
    const off = (value: string) =>
      loadRuntimeEnv({ APPTORIA_AUTO_MERGE: value }, "/h", ROOT).autoMergeOff;
    expect(loadRuntimeEnv({}, "/h", ROOT).autoMergeOff).toBe(false);
    for (const value of ["0", "off", "false", "OFF", " False "]) expect(off(value)).toBe(true);
    for (const value of ["1", "on", "true", "", "no"]) expect(off(value)).toBe(false);
  });

  it("turns learning off with APPTORIA_LEARNING 0, off, or false only (milestone 5 K10)", () => {
    const off = (value: string) =>
      loadRuntimeEnv({ APPTORIA_LEARNING: value }, "/h", ROOT).learningOff;
    expect(loadRuntimeEnv({}, "/h", ROOT).learningOff).toBe(false);
    for (const value of ["0", "off", "false", "OFF", " False "]) expect(off(value)).toBe(true);
    for (const value of ["1", "on", "true", "", "no"]) expect(off(value)).toBe(false);
  });
});

describe("APPTORIA_NOTIFICATIONS (milestone 8 item 28)", () => {
  it("turns desktop notifications off for the session", () => {
    for (const value of ["off", "0", "false", "OFF"]) {
      expect(
        loadRuntimeEnv({ APPTORIA_NOTIFICATIONS: value }, "/home/u", "/f").notificationsOff,
      ).toBe(true);
    }
    expect(loadRuntimeEnv({ APPTORIA_NOTIFICATIONS: "on" }, "/home/u", "/f").notificationsOff).toBe(
      false,
    );
  });
});
