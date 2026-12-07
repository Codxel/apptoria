import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approverPolicy,
  evaluateToolCall,
  reviewerPolicy,
  type ToolCall,
  type ToolPolicy,
} from "../src/index.js";

const BRAIN_TOOLS = ["mcp__brain__brain_search", "mcp__brain__brain_read"];

let base: string;
let worktree: string;
let runDir: string;
let screenshots: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apptoria-hooks-reviewer-")));
  worktree = path.join(base, "worktree");
  runDir = path.join(base, "runs", "T-0001");
  screenshots = path.join(runDir, "04-review", "round-1", "screenshots");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  mkdirSync(path.join(runDir, "02-build", "I1-a1"), { recursive: true });
  mkdirSync(screenshots, { recursive: true });
  writeFileSync(path.join(worktree, "src", "a.ts"), "export {};");
  writeFileSync(path.join(runDir, "02-build", "I1-a1", "transcript.jsonl"), "{}");
  writeFileSync(path.join(screenshots, "home-desktop.png"), "png");
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function call(tool: string, input: unknown): ToolCall {
  return { tool, input, cwd: worktree };
}

function ruleOf(policy: ToolPolicy, c: ToolCall): string {
  const d = evaluateToolCall(policy, c);
  return d.decision === "deny" ? d.ruleId : "allow";
}

describe("reviewerPolicy", () => {
  it("lists only the read tools and has no worktree", () => {
    const policy = reviewerPolicy({ worktree });
    expect(policy.kind).toBe("reviewer");
    expect(policy.tools).toEqual(["Read", "Glob", "Grep"]);
    expect(policy.worktree).toBeUndefined();
    expect(policy.mcpTools).toEqual([]);
  });

  it("allows reads in the worktree", () => {
    const policy = reviewerPolicy({ worktree });
    expect(ruleOf(policy, call("Read", { file_path: "src/a.ts" }))).toBe("allow");
    expect(ruleOf(policy, call("Grep", { pattern: "export", path: "src" }))).toBe("allow");
    expect(ruleOf(policy, call("Glob", { pattern: "src/**/*.ts" }))).toBe("allow");
  });

  it("denies Write, Edit, and Bash", () => {
    const policy = reviewerPolicy({ worktree });
    expect(ruleOf(policy, call("Write", { file_path: "src/b.ts", content: "x" }))).toBe("G1");
    expect(
      ruleOf(policy, call("Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" })),
    ).toBe("G1");
    expect(ruleOf(policy, call("Bash", { command: "ls" }))).toBe("G1");
  });

  it("denies secret files and reads outside the roots, including builder transcripts", () => {
    const policy = reviewerPolicy({ worktree, screenshotsDir: screenshots });
    expect(ruleOf(policy, call("Read", { file_path: ".env" }))).toBe("G2");
    expect(ruleOf(policy, call("Read", { file_path: path.join(base, "other.txt") }))).toBe("G3");
    expect(
      ruleOf(
        policy,
        call("Read", { file_path: path.join(runDir, "02-build", "I1-a1", "transcript.jsonl") }),
      ),
    ).toBe("G3");
    expect(ruleOf(policy, call("Grep", { pattern: "x", path: runDir }))).toBe("G3");
  });

  it("allows the screenshots folder only when given", () => {
    const shot = path.join(screenshots, "home-desktop.png");
    expect(ruleOf(reviewerPolicy({ worktree }), call("Read", { file_path: shot }))).toBe("G3");
    expect(
      ruleOf(
        reviewerPolicy({ worktree, screenshotsDir: screenshots }),
        call("Read", { file_path: shot }),
      ),
    ).toBe("allow");
  });

  it("allows only the brain tools it was given", () => {
    const policy = reviewerPolicy({ worktree, mcpTools: BRAIN_TOOLS });
    expect(ruleOf(policy, call("mcp__brain__brain_search", { query: "sql" }))).toBe("allow");
    expect(ruleOf(policy, call("mcp__other__tool", {}))).toBe("MCP1");
    expect(
      ruleOf(reviewerPolicy({ worktree }), call("mcp__brain__brain_search", { query: "sql" })),
    ).toBe("MCP1");
  });
});

describe("approverPolicy", () => {
  it("has no tools and no read roots", () => {
    const policy = approverPolicy({ mcpTools: BRAIN_TOOLS });
    expect(policy.kind).toBe("approver");
    expect(policy.tools).toEqual([]);
    expect(policy.readRoots).toEqual([]);
  });

  it("denies Read, Grep, and Bash and allows the brain tools", () => {
    const policy = approverPolicy({ mcpTools: BRAIN_TOOLS });
    expect(ruleOf(policy, call("Read", { file_path: "src/a.ts" }))).toBe("G1");
    expect(ruleOf(policy, call("Grep", { pattern: "x" }))).toBe("G1");
    expect(ruleOf(policy, call("Bash", { command: "ls" }))).toBe("G1");
    expect(ruleOf(policy, call("mcp__brain__brain_read", { path: "brain/security.md" }))).toBe(
      "allow",
    );
    expect(
      ruleOf(approverPolicy(), call("mcp__brain__brain_read", { path: "brain/security.md" })),
    ).toBe("MCP1");
  });
});
