import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  evaluateToolCall,
  guardFor,
  noToolsPolicy,
  supervisorPolicy,
  type ToolCall,
  type ToolPolicy,
} from "../src/index.js";

let base: string;
let workspace: string;
let factoryBrain: string;
let policy: ToolPolicy;

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apptoria-hooks-supervisor-")));
  workspace = path.join(base, "workspace");
  factoryBrain = path.join(base, "factory", "brain");
  mkdirSync(path.join(workspace, "src"), { recursive: true });
  mkdirSync(path.join(factoryBrain, "decisions"), { recursive: true });
  mkdirSync(path.join(base, "factory", "packages"), { recursive: true });
  writeFileSync(path.join(workspace, "package.json"), "{}");
  writeFileSync(path.join(factoryBrain, "decisions", "0001-x.md"), "# x");
  policy = supervisorPolicy({ readRoots: [workspace, factoryBrain] });
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

function call(tool: string, input: unknown, cwd = workspace): ToolCall {
  return { tool, input, cwd };
}

function ruleOf(decision: ReturnType<typeof evaluateToolCall>): string {
  return decision.decision === "deny" ? decision.ruleId : "allow";
}

describe("supervisorPolicy", () => {
  it("lists only the read tools", () => {
    expect(policy.tools).toEqual(["Read", "Glob", "Grep"]);
  });

  it("allows reads inside the workspace", () => {
    expect(evaluateToolCall(policy, call("Read", { file_path: "package.json" }))).toEqual({
      decision: "allow",
    });
    expect(
      evaluateToolCall(policy, call("Read", { file_path: path.join(workspace, "src", "a.ts") })),
    ).toEqual({ decision: "allow" });
    expect(evaluateToolCall(policy, call("Glob", { pattern: "src/**/*.ts" }))).toEqual({
      decision: "allow",
    });
    expect(evaluateToolCall(policy, call("Grep", { pattern: "export", path: "src" }))).toEqual({
      decision: "allow",
    });
  });

  it("allows reads inside the factory brain", () => {
    const file = path.join(factoryBrain, "decisions", "0001-x.md");
    expect(evaluateToolCall(policy, call("Read", { file_path: file }))).toEqual({
      decision: "allow",
    });
    expect(
      evaluateToolCall(policy, call("Glob", { pattern: "**/*.md", path: factoryBrain })),
    ).toEqual({ decision: "allow" });
    expect(
      evaluateToolCall(policy, call("Glob", { pattern: path.join(factoryBrain, "**", "*.md") })),
    ).toEqual({ decision: "allow" });
  });

  it.each([
    ["Write", { file_path: "src/a.ts", content: "x" }],
    ["Edit", { file_path: "src/a.ts", old_string: "a", new_string: "b" }],
    ["NotebookEdit", { notebook_path: "a.ipynb", new_source: "" }],
    ["Bash", { command: "ls" }],
    ["WebFetch", { url: "https://example.com" }],
    ["WebSearch", { query: "x" }],
    ["Agent", { prompt: "x" }],
    ["SomethingNew", {}],
  ])("denies %s with G1", (tool, input) => {
    expect(ruleOf(evaluateToolCall(policy, call(tool, input)))).toBe("G1");
  });

  it("denies a tool server tool it was not granted with MCP1", () => {
    const decision = evaluateToolCall(policy, call("mcp__fs__read_file", { path: "package.json" }));
    expect(ruleOf(decision)).toBe("MCP1");
  });

  it("denies reading secrets with G2", () => {
    expect(ruleOf(evaluateToolCall(policy, call("Read", { file_path: ".env" })))).toBe("G2");
    expect(
      ruleOf(evaluateToolCall(policy, call("Read", { file_path: path.join(workspace, ".env") }))),
    ).toBe("G2");
    expect(ruleOf(evaluateToolCall(policy, call("Glob", { pattern: "**/*.pem" })))).toBe("G2");
    expect(ruleOf(evaluateToolCall(policy, call("Grep", { pattern: "x", glob: ".env*" })))).toBe(
      "G2",
    );
    expect(evaluateToolCall(policy, call("Read", { file_path: ".env.example" }))).toEqual({
      decision: "allow",
    });
  });

  it("denies reads outside the roots with G3", () => {
    const outside = path.join(base, "factory", "packages", "x.ts");
    expect(ruleOf(evaluateToolCall(policy, call("Read", { file_path: outside })))).toBe("G3");
    expect(ruleOf(evaluateToolCall(policy, call("Read", { file_path: "../factory/x" })))).toBe(
      "G3",
    );
    expect(ruleOf(evaluateToolCall(policy, call("Grep", { pattern: "x", path: base })))).toBe("G3");
    expect(ruleOf(evaluateToolCall(policy, call("Glob", { pattern: "../../**" })))).toBe("G3");
    expect(
      ruleOf(evaluateToolCall(policy, call("Glob", { pattern: path.join(base, "**", "*.ts") }))),
    ).toBe("G3");
  });

  it("denies malformed input with G4", () => {
    expect(ruleOf(evaluateToolCall(policy, call("Read", null)))).toBe("G4");
    expect(ruleOf(evaluateToolCall(policy, call("Read", "package.json")))).toBe("G4");
    expect(ruleOf(evaluateToolCall(policy, call("Read", { file_path: 1 })))).toBe("G4");
    expect(ruleOf(evaluateToolCall(policy, call("Read", { file_path: "" })))).toBe("G4");
    expect(ruleOf(evaluateToolCall(policy, call("Glob", {})))).toBe("G4");
    expect(ruleOf(evaluateToolCall(policy, call("Grep", { pattern: "x", glob: 1 })))).toBe("G4");
    expect(ruleOf(evaluateToolCall(policy, null as unknown as ToolCall))).toBe("G4");
  });

  it("denies with internal_error when the evaluator throws", () => {
    const input = {};
    Object.defineProperty(input, "file_path", {
      enumerable: true,
      get() {
        throw new Error("boom");
      },
    });
    const decision = evaluateToolCall(policy, call("Read", input));
    expect(decision).toMatchObject({ decision: "deny", ruleId: "internal_error" });
  });

  it("guardFor applies the same decisions", async () => {
    const guard = guardFor(policy);
    expect(await guard(call("Read", { file_path: "package.json" }))).toEqual({ decision: "allow" });
    expect(await guard(call("Bash", { command: "ls" }))).toMatchObject({ ruleId: "G1" });
  });
});

describe("noToolsPolicy", () => {
  it("has no tools and denies everything", () => {
    const none = noToolsPolicy();
    expect(none.tools).toEqual([]);
    for (const tool of ["Read", "Glob", "Grep", "Write", "Bash"]) {
      expect(ruleOf(evaluateToolCall(none, call(tool, { file_path: "package.json" })))).toBe("G1");
    }
  });
});
