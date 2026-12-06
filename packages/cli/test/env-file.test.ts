import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { envFilePath, withEnvFile } from "../src/env-file.js";

describe("withEnvFile", () => {
  const dir = () => mkdtempSync(join(tmpdir(), "apptoria-envfile-"));

  it("adds the file's values without touching process.env", () => {
    const root = dir();
    writeFileSync(
      envFilePath(root),
      '﻿# comment\nANTHROPIC_API_KEY=sk-file\nAPPTORIA_TENANT_ID="acme"\nEMPTY=\n',
    );
    const env = withEnvFile({ PATH: "/bin" }, envFilePath(root));
    expect(env).toEqual({ PATH: "/bin", ANTHROPIC_API_KEY: "sk-file", APPTORIA_TENANT_ID: "acme" });
    expect(process.env.ANTHROPIC_API_KEY).not.toBe("sk-file");
  });

  it("lets the real environment win, unless it is blank", () => {
    const root = dir();
    writeFileSync(envFilePath(root), "ANTHROPIC_API_KEY=sk-file\nAPPTORIA_OPERATOR=file\n");
    const env = withEnvFile(
      { ANTHROPIC_API_KEY: "sk-shell", APPTORIA_OPERATOR: " " },
      envFilePath(root),
    );
    expect(env.ANTHROPIC_API_KEY).toBe("sk-shell");
    expect(env.APPTORIA_OPERATOR).toBe("file");
  });

  it("returns the environment unchanged when there is no file", () => {
    const base = { PATH: "/bin" };
    expect(withEnvFile(base, envFilePath(dir()))).toBe(base);
  });
});
