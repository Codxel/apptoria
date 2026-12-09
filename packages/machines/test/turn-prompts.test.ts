import type { ReviewBundle } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import {
  BUILDER_PROMPT_VERSION,
  builderCall,
  PLAN_PROMPT_VERSION,
  planCall,
  REVIEWER_PROMPT_VERSION,
  reviewerCall,
  type SyncFixItem,
  validatePlan,
} from "../src/index.js";
import { allowAll, analysis, brain, spec, task } from "./fixtures.js";

/** Milestone 7 tests TA1 to TA5. */

/** The versions of milestone 6, from its snapshots: the instruction and the block change them. */
const M6_PLAN_PROMPT_VERSION = "e5e4536f9584";
const M6_BUILDER_PROMPT_VERSION = "7eb41223967c";
/** The versions after WP3, before the sync item (builder) and the scope paragraph (reviewers). */
const WP3_BUILDER_PROMPT_VERSION = "0826454449f8";
const WP3_REVIEWER_PROMPT_VERSION = "b78ce1f0b273";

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

describe("the builder prompt for a sync item (TA3)", () => {
  const sync = (extra: Partial<SyncFixItem> = {}): SyncFixItem => ({
    source: "sync",
    reason: "common_files",
    instruction: "Integrate main into this change.",
    defaultBranch: "main",
    defaultSha: "0123456789abcdef0123",
    mergeInProgress: false,
    commonFiles: ["src/cart.ts"],
    conflicts: [],
    refusals: [],
    ...extra,
  });
  const call = (item: SyncFixItem) =>
    builderCall({
      task,
      spec,
      unit: { kind: "fix", round: 3, changes: [item] },
      attempt: 1,
      verifyCommands: { test: "pnpm test" },
      cwd: "/ws",
      guard: allowAll,
      tools: ["Read"],
    });
  const ROLE =
    "The factory merged the default branch into this branch because it moved while this change was reviewed.";
  const IN_PROGRESS = "A merge is in progress in this worktree.";
  const CONCLUDED = "The merge is already committed.";
  const NEVER_SYNC =
    "Never push, rebase, start a merge, switch or create branches, or touch the default branch. The factory started the merge in this worktree; when one is in progress, you conclude it with git commit, which is allowed.";

  it("a clean merge of common files: the merge is committed, the common files are listed", () => {
    const c = call(sync({ theirChanges: "diff --git a/src/cart.ts b/src/cart.ts\n+x\n" }));
    const sys = systemText(c);
    expect(sys).toContain(ROLE);
    expect(sys).toContain(CONCLUDED);
    expect(sys).not.toContain(IN_PROGRESS);
    expect(sys).toContain(NEVER_SYNC);
    expect(c.prompt).toContain(
      "Integrate the default branch into the change of task T-0001. This is sync round 3, build attempt 1.",
    );
    expect(c.prompt).toContain("The factory merged main at 0123456789ab into your branch.");
    expect(c.prompt).toContain("Files both sides changed:\n- src/cart.ts");
    expect(c.prompt).toContain(
      "<their_changes>\ndiff --git a/src/cart.ts b/src/cart.ts\n+x\n</their_changes>",
    );
    expect(c.prompt).not.toContain("Files with conflicts:");
    expect(c.prompt).not.toContain("<install_output>");
  });

  it("a conflict in progress: resolve, stage, and conclude with git commit", () => {
    const c = call(
      sync({ reason: "merge_conflict", mergeInProgress: true, conflicts: ["src/cart.ts"] }),
    );
    expect(systemText(c)).toContain(IN_PROGRESS);
    expect(systemText(c)).not.toContain(CONCLUDED);
    expect(c.prompt).toContain("Files with conflicts:\n- src/cart.ts");
  });

  it("a refused combine: the refusal in words, and the lockfile rule", () => {
    const c = call(
      sync({
        reason: "combine_refused",
        mergeInProgress: true,
        commonFiles: ["package.json"],
        conflicts: ["package.json"],
        refusals: ["package.json: both sides changed the version of left"],
        outputTail: "npm ERR! something",
      }),
    );
    expect(systemText(c)).toContain(IN_PROGRESS);
    expect(systemText(c)).toContain("Never edit the lockfile by hand.");
    expect(c.prompt).toContain(
      "Shared files the factory could not combine by rule:\n- package.json: both sides changed the version of left",
    );
    expect(c.prompt).toContain("<install_output>\nnpm ERR! something\n</install_output>");
  });

  it("has no 'never merge' contradiction, and a finding fix keeps the plain rule", () => {
    for (const mergeInProgress of [true, false]) {
      const sys = systemText(call(sync({ mergeInProgress })));
      expect(sys).not.toMatch(/Never push, rebase, merge,/);
      expect(sys).not.toContain("Fix the review findings");
    }
    const plain = builderCall({
      task,
      spec,
      unit: { kind: "fix", round: 2, changes: [{ source: "operator", instruction: "Fix it." }] },
      attempt: 1,
      verifyCommands: { test: "pnpm test" },
      cwd: "/ws",
      guard: allowAll,
      tools: ["Read"],
    });
    expect(systemText(plain)).not.toContain(ROLE);
    expect(systemText(plain)).not.toContain("start a merge");
  });
});

describe("the reviewer prompt with a scope (TA4)", () => {
  const files = ["src/cart.ts", "package.json"];
  const bundle = (scope?: ReviewBundle["scope"]): ReviewBundle => ({
    schemaVersion: 1,
    taskId: "T-0001",
    round: 3,
    baseSha: "base",
    headSha: "head",
    branch: "factory/T-0001-x",
    files: files.map((path) => ({
      path,
      status: "modified" as const,
      additions: 1,
      deletions: 0,
      binary: false,
      inPrompt: "inline" as const,
    })),
    changedSinceLastReview: files,
    diffPath: "04-review/round-3/diff.patch",
    ci: [],
    ui: { hasUi: false, reason: "no UI files", screenshots: "not_applicable" },
    ...(scope ? { scope } : {}),
  });
  const call = (b: ReviewBundle) =>
    reviewerCall({
      kind: "code",
      task,
      spec,
      bundle: b,
      diff: "diff --git a/src/cart.ts b/src/cart.ts\n+x",
      brain,
      previousFindings: [],
      cwd: "/ws",
      tools: ["Read"],
      guard: allowAll,
      toolServers: [],
    });

  it("holds the scope paragraph with the reviewed round and the file list", () => {
    const c = call(
      bundle({
        kind: "since_reviewed",
        reviewedHeadSha: "reviewed",
        reviewedRound: 1,
        defaultSha: "m",
        unchangedFiles: 4,
      }),
    );
    expect(c.prompt).toContain(
      "This change was approved at review round 1. The default branch was merged in since then, and only the files in <changed_files> changed: src/cart.ts, package.json.",
    );
    expect(c.prompt).toContain("The rest of the change is unchanged since round 1");
  });

  it("leaves it out with no scope", () => {
    expect(call(bundle()).prompt).not.toContain("was approved at review round");
  });
});

describe("prompt version change detection (TA5)", () => {
  it("the builder and the reviewers have new versions after milestone 7 WP5", () => {
    expect(BUILDER_PROMPT_VERSION).toMatch(/^[0-9a-f]{12}$/);
    expect(BUILDER_PROMPT_VERSION).not.toBe(WP3_BUILDER_PROMPT_VERSION);
    expect(BUILDER_PROMPT_VERSION).not.toBe(M6_BUILDER_PROMPT_VERSION);
    expect(REVIEWER_PROMPT_VERSION).toMatch(/^[0-9a-f]{12}$/);
    expect(REVIEWER_PROMPT_VERSION).not.toBe(WP3_REVIEWER_PROMPT_VERSION);
    expect(PLAN_PROMPT_VERSION).not.toBe(M6_PLAN_PROMPT_VERSION);
  });

  it("matches the snapshots of a sync builder prompt and a scoped reviewer prompt", () => {
    const builder = builderCall({
      task,
      spec,
      unit: {
        kind: "fix",
        round: 2,
        changes: [
          {
            source: "sync",
            reason: "merge_conflict",
            instruction: "Integrate main into this change.",
            defaultBranch: "main",
            defaultSha: "0123456789abcdef",
            mergeInProgress: true,
            commonFiles: ["src/cart.ts"],
            conflicts: ["src/cart.ts"],
            refusals: [],
          },
        ],
      },
      attempt: 1,
      verifyCommands: { test: "pnpm test" },
      cwd: "/ws",
      guard: allowAll,
      tools: ["Read"],
    });
    expect({
      promptVersion: builder.promptVersion,
      system: systemText(builder),
      prompt: builder.prompt,
    }).toMatchSnapshot();
    const reviewer = reviewerCall({
      kind: "code",
      task,
      spec,
      bundle: {
        schemaVersion: 1,
        taskId: "T-0001",
        round: 3,
        baseSha: "base",
        headSha: "head",
        branch: "factory/T-0001-x",
        files: [
          {
            path: "src/cart.ts",
            status: "modified",
            additions: 1,
            deletions: 0,
            binary: false,
            inPrompt: "inline",
          },
        ],
        changedSinceLastReview: ["src/cart.ts"],
        diffPath: "04-review/round-3/diff.patch",
        ci: [],
        ui: { hasUi: false, reason: "no UI files", screenshots: "not_applicable" },
        scope: {
          kind: "since_reviewed",
          reviewedHeadSha: "reviewed",
          reviewedRound: 1,
          defaultSha: "m",
          unchangedFiles: 2,
        },
      },
      diff: "diff --git a/src/cart.ts b/src/cart.ts\n+x",
      brain,
      previousFindings: [],
      cwd: "/ws",
      tools: ["Read"],
      guard: allowAll,
      toolServers: [],
    });
    expect({ promptVersion: reviewer.promptVersion, prompt: reviewer.prompt }).toMatchSnapshot();
  });
});
