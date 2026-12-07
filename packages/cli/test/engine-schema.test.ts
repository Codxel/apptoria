import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineSchema } from "@apptoria/adapters";
import {
  ApproverOutputSchema,
  ReviewerOutputSchema,
  ScopeRulingOutputSchema,
} from "@apptoria/core";
import {
  BuilderOutputSchema,
  NormalizerOutputSchema,
  SupervisorAnalyzeWireSchema,
  SupervisorPlanOutputSchema,
  wireJsonSchema,
} from "@apptoria/machines";
import { describe, expect, it } from "vitest";
import { claudeBinary } from "./claude-binary.js";

const SCHEMAS = {
  normalizer: NormalizerOutputSchema,
  supervisorAnalyze: SupervisorAnalyzeWireSchema,
  supervisorPlan: SupervisorPlanOutputSchema,
  builder: BuilderOutputSchema,
  // Milestone 2 wire schemas; the WIRE_SCHEMAS registry (work package 6) replaces this map.
  supervisorScope: ScopeRulingOutputSchema,
  reviewer: ReviewerOutputSchema,
  approver: ApproverOutputSchema,
};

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
