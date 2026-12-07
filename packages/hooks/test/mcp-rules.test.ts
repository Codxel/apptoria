import { describe, expect, it } from "vitest";
import {
  builderPolicy,
  evaluateToolCall,
  noToolsPolicy,
  parseMcpToolName,
  supervisorPolicy,
  type ToolCall,
} from "../src/index.js";

const SEARCH = "mcp__brain__brain_search";
const READ = "mcp__brain__brain_read";
const BRAIN_TOOLS = [SEARCH, READ];
const policy = supervisorPolicy({ readRoots: ["/w"], mcpTools: BRAIN_TOOLS });

function rule(call: Partial<ToolCall> & { tool: string }, p = policy): string {
  const decision = evaluateToolCall(p, { input: {}, cwd: "/w", ...call });
  return decision.decision === "deny" ? decision.ruleId : "allow";
}

describe("tool server names", () => {
  it("parses mcp__<server>__<tool>", () => {
    expect(parseMcpToolName(SEARCH)).toEqual({ server: "brain", tool: "brain_search" });
    expect(parseMcpToolName("mcp__brain")).toBeUndefined();
    expect(parseMcpToolName("mcp____x")).toBeUndefined();
    expect(parseMcpToolName("Read")).toBeUndefined();
  });

  it("defaults every policy to no tool server tools and rejects malformed names", () => {
    expect(supervisorPolicy({ readRoots: [] }).mcpTools).toEqual([]);
    expect(builderPolicy({ worktree: "/w" }).mcpTools).toEqual([]);
    expect(noToolsPolicy().mcpTools).toEqual([]);
    expect(builderPolicy({ worktree: "/w", mcpTools: BRAIN_TOOLS }).mcpTools).toEqual(BRAIN_TOOLS);
    expect(() => supervisorPolicy({ readRoots: [], mcpTools: ["brain_search"] })).toThrow();
  });
});

describe("MCP1: only granted tools", () => {
  it("allows a granted brain tool", () => {
    expect(rule({ tool: SEARCH, input: { query: "security" } })).toBe("allow");
    expect(rule({ tool: READ, input: { path: "brain/security.md" } })).toBe("allow");
  });

  it("denies an unknown or ungranted tool server tool", () => {
    expect(rule({ tool: "mcp__other__run", input: {} })).toBe("MCP1");
    expect(rule({ tool: "mcp__brain__brain_write", input: { path: "brain/x.md" } })).toBe("MCP1");
    expect(rule({ tool: SEARCH, input: { query: "x" } }, supervisorPolicy({ readRoots: [] }))).toBe(
      "MCP1",
    );
    expect(rule({ tool: SEARCH, input: { query: "x" } }, noToolsPolicy())).toBe("MCP1");
    expect(rule({ tool: "mcp__", input: {} })).toBe("MCP1");
  });
});

describe("MCP2: provenance", () => {
  it("accepts an in-process server with the matching name, or no provenance", () => {
    const input = { query: "x" };
    expect(rule({ tool: SEARCH, input, mcpServer: { name: "brain", source: "sdk" } })).toBe(
      "allow",
    );
    expect(rule({ tool: SEARCH, input })).toBe("allow");
  });

  it("denies another source or a mismatched server name", () => {
    const input = { query: "x" };
    expect(rule({ tool: SEARCH, input, mcpServer: { name: "brain", source: "user" } })).toBe(
      "MCP2",
    );
    expect(rule({ tool: SEARCH, input, mcpServer: { name: "evil", source: "sdk" } })).toBe("MCP2");
  });
});

describe("MCP3: brain tool input", () => {
  it.each([
    [SEARCH, {}],
    [SEARCH, { query: "" }],
    [SEARCH, { query: "x".repeat(201) }],
    [SEARCH, { query: "x", layer: "global" }],
    [SEARCH, { query: "x", tags: [1] }],
    [SEARCH, { query: "x", tags: Array(9).fill("t") }],
    [SEARCH, { query: "x", limit: "5" }],
    [SEARCH, { query: "x", extra: { nested: true } }],
    [READ, {}],
    [READ, { path: "brain/../.env.md" }],
    [READ, { path: "brain/security.txt" }],
    [READ, { path: "/etc/passwd" }],
    [READ, { path: "brain\\security.md" }],
    [READ, { path: "brain/security.md", layer: 3 }],
    [READ, "brain/security.md"],
  ])("%s denies %j", (tool, input) => {
    expect(rule({ tool, input })).toBe("MCP3");
  });

  it("allows valid optional fields and unknown primitive keys", () => {
    expect(
      rule({ tool: SEARCH, input: { query: "x", tags: ["a"], layer: "project", limit: 3 } }),
    ).toBe("allow");
    expect(
      rule({ tool: READ, input: { path: "brain/decisions/0001-x.md", layer: "factory" } }),
    ).toBe("allow");
    expect(rule({ tool: SEARCH, input: { query: "x", note: "hi" } })).toBe("allow");
  });
});
