import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  approverPolicy,
  brainWriterPolicy,
  builderPolicy,
  evaluateToolCall,
  guardFor,
  reviewerPolicy,
  supervisorPolicy,
  type ToolPolicy,
} from "../src/index.js";

// P1 (milestone 5 design 6.3 and 14): the brain writer reads the brain through its two tools and
// writes nothing; no other agent may write under brain/.

let base: string;
let worktree: string;
const BRAIN_TOOLS = ["mcp__brain__brain_search", "mcp__brain__brain_read"];

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apptoria-hooks-writer-")));
  worktree = path.join(base, "worktrees", "T-0001");
  mkdirSync(path.join(worktree, "brain", "decisions"), { recursive: true });
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function decide(policy: ToolPolicy, tool: string, input: unknown): string {
  const d = evaluateToolCall(policy, { tool, input, cwd: worktree });
  return d.decision === "deny" ? d.ruleId : "allow";
}

describe("brainWriterPolicy (P1)", () => {
  const policy = () =>
    brainWriterPolicy({ mcpTools: [...BRAIN_TOOLS, "mcp__github__merge_pull_request"] });

  it("has no built-in tools, no read roots, no worktree, and only the two brain tools", () => {
    const p = policy();
    expect(p.kind).toBe("brainWriter");
    expect(p.tools).toEqual([]);
    expect(p.readRoots).toEqual([]);
    expect(p.worktree).toBeUndefined();
    expect(p.mcpTools).toEqual(BRAIN_TOOLS);
    expect(Object.isFrozen(p)).toBe(true);
    expect(brainWriterPolicy().mcpTools).toEqual([]);
  });

  it.each([
    ["Read", { file_path: "brain/product.md" }],
    ["Glob", { pattern: "brain/**/*.md" }],
    ["Grep", { pattern: "x" }],
    ["Write", { file_path: "brain/lessons/x.md", content: "x" }],
    ["Edit", { file_path: "brain/glossary.md", old_string: "a", new_string: "b" }],
    ["NotebookEdit", { notebook_path: "a.ipynb", new_source: "x" }],
    ["Bash", { command: "ls brain" }],
    ["WebFetch", { url: "https://example.com" }],
    ["WebSearch", { query: "x" }],
    ["Task", { prompt: "x" }],
    ["TodoWrite", { todos: [] }],
  ])("denies the built-in tool %s", (tool, input) => {
    expect(decide(policy(), tool, input)).toBe("G1");
  });

  it("allows brain_search and brain_read and denies any other tool server tool", () => {
    expect(decide(policy(), "mcp__brain__brain_search", { query: "orders" })).toBe("allow");
    expect(decide(policy(), "mcp__brain__brain_read", { path: "brain/product.md" })).toBe("allow");
    expect(decide(policy(), "mcp__github__merge_pull_request", {})).not.toBe("allow");
    expect(decide(policy(), "mcp__brain__brain_write", { path: "brain/x.md" })).not.toBe("allow");
  });

  it("denies through guardFor, as the engine calls it", async () => {
    const guard = guardFor(policy());
    for (const tool of ["Read", "Write", "Bash"]) {
      const d = await guard({ tool, input: {}, cwd: worktree });
      expect(d.decision, tool).toBe("deny");
    }
  });
});

describe("no other agent writes under brain/ (P1)", () => {
  const all = (): [string, ToolPolicy][] => [
    ["builder", builderPolicy({ worktree })],
    ["reviewer", reviewerPolicy({ worktree })],
    ["supervisor", supervisorPolicy({ readRoots: [worktree] })],
    ["approver", approverPolicy()],
  ];

  it.each([
    "brain/decisions/0001-x.md",
    "brain/lessons/2026-12-07-T-0001-x.md",
    "brain/glossary.md",
    "brain/security.md",
  ])("denies Write, Edit, and Bash on %s", (file) => {
    for (const [name, p] of all()) {
      expect(decide(p, "Write", { file_path: file, content: "x" }), name).not.toBe("allow");
      expect(
        decide(p, "Edit", { file_path: file, old_string: "a", new_string: "b" }),
        name,
      ).not.toBe("allow");
      expect(decide(p, "Bash", { command: `rm ${file}` }), name).not.toBe("allow");
    }
  });
});
