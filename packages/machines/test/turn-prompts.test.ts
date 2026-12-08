import { describe, expect, it } from "vitest";
import {
  BUILDER_PROMPT_VERSION,
  builderCall,
  PLAN_PROMPT_VERSION,
  planCall,
  validatePlan,
} from "../src/index.js";
import { allowAll, analysis, brain, spec, task } from "./fixtures.js";

/** Milestone 7 tests TA1 and TA2. */

/** The versions of milestone 6, from its snapshots: the instruction and the block change them. */
const M6_PLAN_PROMPT_VERSION = "e5e4536f9584";
const M6_BUILDER_PROMPT_VERSION = "7eb41223967c";

const AFFECTED_FILES_INSTRUCTION =
  "List affectedFiles: every file you expect to create or change, as a path from the repository root with forward slashes. Name a folder (ending in /) only when this task creates several new files in it that you cannot name yet. Other tasks of this product wait for the files you list, so do not list files you only read, and do not list a parent folder to be safe.";

function systemText(c: { systemPrompt: { kind: string } }): string {
  const sp = c.systemPrompt as
    | { kind: "custom"; text: string }
    | { kind: "coding_agent"; append: string };
  return sp.kind === "custom" ? sp.text : sp.append;
}

describe("the plan prompt and validatePlan (TA1)", () => {
  const c = planCall({
    task,
    analysis: analysis(),
    history: [],
    brain,
    cwd: "/ws",
    factoryBrainDir: "/factory/brain",
    guard: allowAll,
    tools: ["Read"],
    validate: async () => [],
  });

  it("holds the new affectedFiles instruction and has a new prompt version", () => {
    expect(`${systemText(c)}\n${c.prompt}`).toContain(AFFECTED_FILES_INSTRUCTION);
    expect(`${systemText(c)}\n${c.prompt}`).not.toContain(
      "List affectedFiles from the repository: the files you expect to create or change.",
    );
    expect(c.promptVersion).toBe(PLAN_PROMPT_VERSION);
    expect(PLAN_PROMPT_VERSION).not.toBe(M6_PLAN_PROMPT_VERSION);
  });

  const { schemaVersion: _v, taskId: _t, ...base } = { ...spec, language: "en" as const };
  const brainExists = async () => true;
  const withFiles = (affectedFiles: string[]) =>
    validatePlan({ ...base, affectedFiles }, { brainExists });

  it("rejects an absolute path and a path that leaves the repository, naming the path", async () => {
    const errors = await withFiles(["/etc/passwd", "src/../../secret.txt", "src/ok.ts"]);
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('affectedFiles[0] "/etc/passwd"');
    expect(errors[0]).toContain("absolute");
    expect(errors[1]).toContain('affectedFiles[1] "src/../../secret.txt"');
    expect(errors[1]).toContain("..");
  });

  it("rejects a drive letter, a glob, and the repository root", async () => {
    const errors = await withFiles(["C:\\work\\a.ts", "src/*.ts", "./"]);
    expect(errors).toHaveLength(3);
    expect(errors[0]).toContain("drive letter");
    expect(errors[1]).toContain("globs");
    expect(errors[2]).toContain("repository root");
  });

  it("accepts a folder with a slash, backslashes, and a brain path (which holds nothing)", async () => {
    expect(
      await withFiles(["src/api/", "src\\cart.ts", "./docs/guide.md", "brain/decisions/x.md"]),
    ).toEqual([]);
    expect(await withFiles([])).toEqual([]);
  });
});

describe("the builder prompt with changed_since_plan (TA2)", () => {
  const input = {
    task,
    spec,
    unit: { kind: "increment" as const, index: 0 },
    attempt: 1,
    verifyCommands: { test: "pnpm test" },
    cwd: "/ws",
    guard: allowAll,
    tools: ["Read"],
  };
  const note =
    "- docs/guide.md: modified by T-0001 (Add one), +1 -0\n\ndiff --git a/docs/guide.md b/docs/guide.md\n+one\n";

  it("holds the block with the fixed text when given, for an increment unit", () => {
    const c = builderCall({ ...input, changedSincePlan: note });
    expect(c.prompt).toContain(
      [
        "<changed_since_plan>",
        "The default branch changed after this plan was written. These changes are already in your worktree:",
        note.trim(),
        "Build on the files as they are now. Keep the plan's scope. Do not undo these changes.",
        "</changed_since_plan>",
      ].join("\n"),
    );
    expect(c.promptVersion).toBe(BUILDER_PROMPT_VERSION);
    expect(BUILDER_PROMPT_VERSION).not.toBe(M6_BUILDER_PROMPT_VERSION);
  });

  it("leaves it out when not given, when empty, and for a fix unit", () => {
    expect(builderCall(input).prompt).not.toContain("changed_since_plan");
    expect(builderCall({ ...input, changedSincePlan: "  \n" }).prompt).not.toContain(
      "changed_since_plan",
    );
    const fix = builderCall({
      ...input,
      changedSincePlan: note,
      unit: { kind: "fix", round: 1, changes: [{ source: "operator", instruction: "Fix it." }] },
    });
    expect(fix.prompt).not.toContain("changed_since_plan");
  });
});
