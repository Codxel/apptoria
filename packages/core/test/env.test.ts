import { describe, expect, it } from "vitest";
import { loadRuntimeEnv } from "../src/env.js";

describe("loadRuntimeEnv", () => {
  it("uses local defaults under the home folder", () => {
    const env = loadRuntimeEnv({}, "/home/op");
    expect(env).toEqual({
      home: "/home/op/.apptoria",
      dbPath: "/home/op/.apptoria/factory.db",
      runsDir: "/home/op/.apptoria/runs",
      projectsDir: "/home/op/apptoria-projects",
      tenantId: "local",
      operator: "operator",
    });
  });

  it("reads every setting from environment variables", () => {
    const env = loadRuntimeEnv(
      {
        APPTORIA_HOME: "/data",
        APPTORIA_DB_PATH: "~/db/f.db",
        APPTORIA_PROJECTS_DIR: "/work",
        APPTORIA_TENANT_ID: "acme",
        APPTORIA_OPERATOR: "ops",
        APPTORIA_CONFIG: "/etc/apptoria/config.js",
      },
      "/home/op",
    );
    expect(env).toEqual({
      home: "/data",
      dbPath: "/home/op/db/f.db",
      runsDir: "/data/runs",
      projectsDir: "/work",
      tenantId: "acme",
      operator: "ops",
      configPath: "/etc/apptoria/config.js",
    });
  });

  it("ignores blank values", () => {
    expect(loadRuntimeEnv({ APPTORIA_TENANT_ID: "  " }, "/h").tenantId).toBe("local");
  });
});
