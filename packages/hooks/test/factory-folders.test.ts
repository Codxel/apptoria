import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  builderPolicy,
  evaluateToolCall,
  reviewerPolicy,
  supervisorPolicy,
  type ToolPolicy,
} from "../src/index.js";

// Milestone 3 design section 12: agents never reach the runner's files or the backups.
let home: string;
let worktree: string;

beforeAll(() => {
  home = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apptoria-hooks-folders-")));
  worktree = path.join(home, "worktrees", "local", "demo", "T-0001");
  mkdirSync(worktree, { recursive: true });
  for (const rel of [
    "runner/runner.log",
    "runner/notices.jsonl",
    "backups/20261207-031500Z/factory.db",
  ]) {
    const abs = path.join(home, ...rel.split("/"));
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, "x");
  }
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

function decide(policy: ToolPolicy, tool: string, input: unknown): string {
  return evaluateToolCall(policy, { tool, input, cwd: worktree }).decision;
}

describe("runner/ and backups/ are out of reach for agents", () => {
  const targets = () => [
    path.join(home, "runner", "runner.log"),
    path.join(home, "runner", "notices.jsonl"),
    path.join(home, "backups", "20261207-031500Z", "factory.db"),
  ];

  it("builder: no read, write, or edit there; git push and git merge stay denied", () => {
    const policy = builderPolicy({ worktree });
    for (const file of targets()) {
      expect(decide(policy, "Read", { file_path: file })).toBe("deny");
      expect(decide(policy, "Write", { file_path: file, content: "y" })).toBe("deny");
      expect(decide(policy, "Edit", { file_path: file, old_string: "x", new_string: "y" })).toBe(
        "deny",
      );
    }
    expect(decide(policy, "Grep", { pattern: "x", path: path.join(home, "backups") })).toBe("deny");
    expect(decide(policy, "Bash", { command: `cat ${targets()[0]}` })).toBe("deny");
    expect(decide(policy, "Bash", { command: "git push origin main" })).toBe("deny");
    expect(decide(policy, "Bash", { command: "git merge main" })).toBe("deny");
  });

  it("reviewer and supervisor: no read there", () => {
    for (const policy of [
      reviewerPolicy({ worktree }),
      supervisorPolicy({ readRoots: [worktree] }),
    ]) {
      for (const file of targets()) {
        expect(decide(policy, "Read", { file_path: file })).toBe("deny");
      }
      expect(decide(policy, "Glob", { pattern: "**/*", path: path.join(home, "runner") })).toBe(
        "deny",
      );
    }
  });
});
