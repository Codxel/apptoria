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

  it("ignores blank values", () => {
    expect(loadRuntimeEnv({ APPTORIA_TENANT_ID: "  " }, "/h", ROOT).tenantId).toBe("local");
  });
});
