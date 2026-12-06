import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Task } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { run } from "../src/run.js";
import { renderStatus } from "../src/status.js";

function capture(env: Record<string, string> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  return {
    out,
    err,
    io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l), env, homeDir: "/x" },
  };
}

describe("factory CLI", () => {
  it("shows the board for an empty database", async () => {
    const home = mkdtempSync(join(tmpdir(), "apptoria-cli-"));
    const { out, io } = capture({ APPTORIA_HOME: home });
    expect(await run(["status"], io)).toBe(0);
    expect(out.join("\n")).toContain("No tasks yet");
  });

  it("fails on an unknown command", async () => {
    const { err, io } = capture();
    expect(await run(["nope"], io)).toBe(1);
    expect(err.join("\n")).toContain("Unknown command: nope");
  });

  it("prints help by default", async () => {
    const { out, io } = capture();
    expect(await run([], io)).toBe(0);
    expect(out.join("\n")).toContain("Usage: factory");
  });
});

describe("renderStatus", () => {
  it("groups tasks by state in lifecycle order", () => {
    const base: Omit<Task, "id" | "title"> = {
      tenantId: "local",
      projectId: "demo",
      source: "manual",
      kind: "feature",
      description: "",
      attachments: [],
      priority: "normal",
      requestedBy: "operator",
      budgetUsd: 10,
      previews: { mode: "off" },
      language: "en",
      createdAt: "2026-12-06T00:00:00.000Z",
    };
    const text = renderStatus([
      {
        task: { ...base, id: "T-0002", title: "Second" },
        state: "blocked",
        updatedAt: base.createdAt,
        note: "budget exhausted",
      },
      {
        task: { ...base, id: "T-0001", title: "First" },
        state: "queued",
        updatedAt: base.createdAt,
      },
    ]);
    expect(text).toBe(
      [
        "queued (1)",
        "  T-0001  demo  First",
        "blocked (1)",
        "  T-0002  demo  Second  [budget exhausted]",
      ].join("\n"),
    );
  });
});
