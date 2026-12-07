import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAUDE_ENGINE, FAKE_ENGINE } from "@apptoria/adapters";
import { ALL_CAPABILITIES, type EngineDescriptor } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { envFilePath, withEnvFile } from "../src/env-file.js";
import { apiKeyLine, apiKeyLines } from "../src/run.js";

describe("withEnvFile", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "apptoria-envfile-"));

  it("adds the file's values without touching process.env", () => {
    const root = dir();
    writeFileSync(
      envFilePath(root),
      '﻿# comment\nANTHROPIC_API_KEY=sk-file\nAPPTORIA_TENANT_ID="acme"\nEMPTY=\n',
    );
    const { env, fromFile } = withEnvFile({ PATH: "/bin" }, envFilePath(root));
    expect(env).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "sk-file", APPTORIA_TENANT_ID: "acme" });
    expect([...fromFile].sort()).toEqual(["ANTHROPIC_API_KEY", "APPTORIA_TENANT_ID"]);
    expect(process.env.ANTHROPIC_API_KEY).not.toBe("sk-file");
  });

  it("lets the real environment win, unless it is blank", () => {
    const root = dir();
    writeFileSync(envFilePath(root), "ANTHROPIC_API_KEY=sk-file\nAPPTORIA_OPERATOR=file\n");
    const { env, fromFile } = withEnvFile(
      { ANTHROPIC_API_KEY: "sk-shell", APPTORIA_OPERATOR: " " },
      envFilePath(root),
    );
    expect([...fromFile]).toEqual(["APPTORIA_OPERATOR"]);
    expect(env.ANTHROPIC_API_KEY).toBe("sk-shell");
    expect(env.APPTORIA_OPERATOR).toBe("file");
  });

  it("returns the environment unchanged when there is no file", () => {
    const base = { PATH: "/bin" };
    expect(withEnvFile(base, envFilePath(dir())).env).toBe(base);
  });
});

describe("apiKeyLine", () => {
  const io = (env: Record<string, string>, fromFile: string[] = []) => ({
    out: () => {},
    err: () => {},
    env,
    homeDir: "/h",
    factoryRoot: "/f",
    envFromFile: new Set(fromFile),
  });

  it("reports where the key came from without printing it", () => {
    const fromFile = apiKeyLine(
      CLAUDE_ENGINE,
      io({ ANTHROPIC_API_KEY: "sk-ant-x" }, ["ANTHROPIC_API_KEY"]),
    );
    expect(fromFile).toBe("API key: ANTHROPIC_API_KEY found (.env file)");
    expect(apiKeyLine(CLAUDE_ENGINE, io({ ANTHROPIC_API_KEY: "sk-ant-x" }))).toContain(
      "(environment)",
    );
    expect(apiKeyLine(CLAUDE_ENGINE, io({}))).toContain("missing");
    expect(apiKeyLine(FAKE_ENGINE, io({}))).toBe("API key: not needed (fake runner)");
    expect(fromFile).not.toContain("sk-ant-x");
    const odd = apiKeyLine(
      CLAUDE_ENGINE,
      io({ ANTHROPIC_API_KEY: "abc123secret" }, ["ANTHROPIC_API_KEY"]),
    );
    expect(odd).toContain("does not look like");
    expect(odd).not.toContain("abc123secret");
  });

  it("prints one line per provider in use, from each engine's key variable", () => {
    const other: EngineDescriptor = {
      provider: "other-ai",
      capabilities: ALL_CAPABILITIES,
      keyVariable: "OTHER_AI_KEY",
      validate: () => [],
    };
    const catalog = {
      describe: (p: string) => [CLAUDE_ENGINE, other].find((d) => d.provider === p),
    };
    const lines = apiKeyLines(
      ["anthropic", "other-ai"],
      catalog,
      io({ ANTHROPIC_API_KEY: "sk-ant-x" }),
    );
    expect(lines).toEqual([
      "API key: ANTHROPIC_API_KEY found (environment)",
      "API key: OTHER_AI_KEY missing (add it to .env in the factory folder)",
    ]);
    // An override answers for every provider: one line, not one per provider.
    const fake = { describe: () => FAKE_ENGINE };
    expect(apiKeyLines(["anthropic", "other-ai"], fake, io({}))).toEqual([
      "API key: not needed (fake runner)",
    ]);
  });
});
