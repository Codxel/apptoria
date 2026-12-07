import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approverPolicy,
  builderPolicy,
  evaluateToolCall,
  guardFor,
  reviewerPolicy,
  riskClassifierPolicy,
  supervisorPolicy,
  type ToolPolicy,
} from "../src/index.js";

let base: string;
let worktree: string;
let product: string;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apptoria-hooks-risk-")));
  worktree = path.join(base, "worktrees", "T-0001");
  product = path.join(base, "product");
  mkdirSync(path.join(worktree, "src"), { recursive: true });
  mkdirSync(path.join(worktree, ".git", "hooks"), { recursive: true });
  mkdirSync(path.join(product, ".git", "hooks"), { recursive: true });
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function decide(policy: ToolPolicy, tool: string, input: unknown): string {
  const d = evaluateToolCall(policy, { tool, input, cwd: worktree });
  return d.decision === "deny" ? d.ruleId : "allow";
}

describe("riskClassifierPolicy (P1)", () => {
  const policy = () => riskClassifierPolicy();

  it("has no tools, no read roots, no worktree, and no tool server tools", () => {
    const p = policy();
    expect(p.kind).toBe("riskClassifier");
    expect(p.tools).toEqual([]);
    expect(p.readRoots).toEqual([]);
    expect(p.worktree).toBeUndefined();
    expect(p.mcpTools).toEqual([]);
    expect(Object.isFrozen(p)).toBe(true);
  });

  it.each([
    ["Read", { file_path: "src/a.ts" }],
    ["Glob", { pattern: "**/*.ts" }],
    ["Grep", { pattern: "x" }],
    ["Write", { file_path: "src/a.ts", content: "x" }],
    ["Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }],
    ["NotebookEdit", { notebook_path: "a.ipynb", new_source: "x" }],
    ["Bash", { command: "ls" }],
    ["WebFetch", { url: "https://example.com" }],
    ["WebSearch", { query: "x" }],
    ["Task", { prompt: "x" }],
    ["TodoWrite", { todos: [] }],
  ])("denies the built-in tool %s", (tool, input) => {
    expect(decide(policy(), tool, input)).toBe("G1");
  });

  it.each([
    "mcp__brain__brain_search",
    "mcp__brain__brain_read",
    "mcp__github__merge_pull_request",
  ])("denies the tool server tool %s", (tool) => {
    expect(decide(policy(), tool, { query: "x" })).not.toBe("allow");
  });

  it("denies through guardFor, as the engine calls it", async () => {
    const guard = guardFor(policy());
    for (const tool of ["Read", "Bash", "mcp__brain__brain_search"]) {
      const d = await guard({ tool, input: {}, cwd: worktree });
      expect(d.decision, tool).toBe("deny");
    }
  });
});

describe("merge and hook protections still hold for the other policies (P1)", () => {
  const all = (): [string, ToolPolicy][] => [
    ["builder", builderPolicy({ worktree })],
    ["reviewer", reviewerPolicy({ worktree })],
    ["supervisor", supervisorPolicy({ readRoots: [worktree] })],
    ["approver", approverPolicy()],
  ];

  it.each([
    "git merge main",
    "git merge --no-ff factory/T-0001-x",
    "git commit --no-verify -m x",
    "git merge --no-verify main",
  ])("denies `%s` for every policy", (command) => {
    for (const [name, policy] of all()) {
      expect(decide(policy, "Bash", { command }), name).not.toBe("allow");
    }
  });

  it("denies writes and edits of the gate hooks in the worktree and the product repo", () => {
    const targets = [
      ".git/hooks/pre-merge-commit",
      path.join(worktree, ".git", "hooks", "post-merge"),
      path.join(product, ".git", "hooks", "pre-merge-commit"),
    ];
    for (const [name, policy] of all()) {
      for (const file of targets) {
        expect(decide(policy, "Write", { file_path: file, content: "exit 0" }), name).not.toBe(
          "allow",
        );
        expect(
          decide(policy, "Edit", { file_path: file, old_string: "a", new_string: "b" }),
          name,
        ).not.toBe("allow");
        expect(decide(policy, "Bash", { command: `rm ${file}` }), name).not.toBe("allow");
      }
    }
  });
});
