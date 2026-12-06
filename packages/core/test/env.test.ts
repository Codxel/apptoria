import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRuntimeEnv } from "../src/env.js";

describe("loadRuntimeEnv", () => {
  it("uses local defaults under the home folder", () => {
    const homeDir = resolve("/home/op");
    const env = loadRuntimeEnv({}, homeDir);
    expect(env).toEqual({
      home: join(homeDir, ".apptoria"),
      dbPath: join(homeDir, ".apptoria", "factory.db"),
      runsDir: join(homeDir, ".apptoria", "runs"),
      projectsDir: join(homeDir, "apptoria-projects"),
      tenantId: "local",
      operator: "operator",
      worktreesDir: join(homeDir, ".apptoria", "worktrees"),
      agentRunner: "claude",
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
      },
      homeDir,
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
      agentRunner: "claude",
    });
  });

  it("expands a Windows-style home prefix", () => {
    const homeDir = resolve("/home/op");
    expect(loadRuntimeEnv({ APPTORIA_HOME: "~\\factory" }, homeDir).home).toBe(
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
    );
    expect(env.agentRunner).toBe("fake");
    expect(env.fakeScriptPath).toBe(join(homeDir, "s.json"));
    expect(env.factoryBrainDir).toBe(join(homeDir, "b"));
    expect(() => loadRuntimeEnv({ APPTORIA_AGENT_RUNNER: "gpt" }, homeDir)).toThrow();
  });

  it("ignores blank values", () => {
    expect(loadRuntimeEnv({ APPTORIA_TENANT_ID: "  " }, "/h").tenantId).toBe("local");
  });
});
