import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { engineSchema } from "@apptoria/adapters";
import {
  BuilderOutputSchema,
  NormalizerOutputSchema,
  SupervisorAnalyzeWireSchema,
  SupervisorPlanOutputSchema,
  wireJsonSchema,
} from "@apptoria/machines";
import { describe, expect, it } from "vitest";

const SCHEMAS = {
  normalizer: NormalizerOutputSchema,
  supervisorAnalyze: SupervisorAnalyzeWireSchema,
  supervisorPlan: SupervisorPlanOutputSchema,
  builder: BuilderOutputSchema,
};

/** The Claude Code binary that ships with the SDK for this platform, when installed. */
function claudeBinary(): string | undefined {
  try {
    const adapters = createRequire(import.meta.resolve("@apptoria/adapters"));
    const sdk = createRequire(adapters.resolve("@anthropic-ai/claude-agent-sdk"));
    const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`;
    const exe = process.platform === "win32" ? "claude.exe" : "claude";
    const path = join(dirname(sdk.resolve(pkg)), exe);
    return existsSync(path) ? path : undefined;
  } catch {
    return undefined;
  }
}

describe("schemas sent to the engine", () => {
  it.each(Object.entries(SCHEMAS))("%s carries no $schema dialect line", (_name, schema) => {
    const sent = engineSchema(wireJsonSchema(schema));
    expect(sent.$schema).toBeUndefined();
    expect(sent.type).toBe("object");
  });

  // Key-free: the process validates --json-schema before it authenticates, so a fake key is
  // enough (the call then fails with 401, or times out offline) to prove the schema is accepted.
  const bin = claudeBinary();
  it.skipIf(bin === undefined).each(Object.entries(SCHEMAS))(
    "the Claude Code process accepts the %s schema",
    (_name, schema) => {
      const home = join(tmpdir(), "apptoria-engine-schema");
      mkdirSync(home, { recursive: true });
      let output = "";
      try {
        output = execFileSync(
          bin as string,
          [
            "-p",
            "ok",
            "--output-format",
            "json",
            "--json-schema",
            JSON.stringify(engineSchema(wireJsonSchema(schema))),
          ],
          {
            cwd: home,
            encoding: "utf8",
            // A rejected schema exits at once; anything slower got past validation.
            timeout: 20_000,
            stdio: ["ignore", "pipe", "pipe"],
            env: {
              PATH: process.env.PATH ?? "",
              SystemRoot: process.env.SystemRoot ?? "",
              HOME: home,
              USERPROFILE: home,
              CLAUDE_CONFIG_DIR: join(home, "claude"),
              ANTHROPIC_API_KEY: "sk-ant-not-a-real-key",
            },
          },
        );
      } catch (error) {
        const e = error as { stdout?: string; stderr?: string };
        output = `${e.stdout ?? ""}${e.stderr ?? ""}`;
      }
      expect(output).not.toContain("not a valid JSON Schema");
    },
    30_000,
  );
});
