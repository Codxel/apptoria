import {
  type BrainChangeDecision,
  type BrainGateCheck,
  combineRisk,
  type MergeDecision,
  type Risk,
  type RiskGateCheck,
  type TaskRecord,
} from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { evaluateMergeGate, RUN_PATHS, taskIdOfBrainBranch, taskIdOfBranch } from "../src/index.js";

/** `evaluateMergeGate`, what `apptoria gate` answers (milestone 4 design 8.4, O14). */

const HEAD = "a".repeat(40);
const OTHER = "b".repeat(40);
const AT = "2026-12-07T10:00:00.000Z";

function record(id: string, projectId = "demo"): TaskRecord {
  return {
    task: { id, tenantId: "local", projectId } as TaskRecord["task"],
    state: "human_review",
    updatedAt: AT,
    dispatch: "runner",
  } as TaskRecord;
}

function risk(level: "low" | "high", headSha = HEAD): Risk {
  return combineRisk({
    schemaVersion: 1,
    taskId: "T-0001",
    round: 1,
    headSha,
    baseSha: OTHER,
    rulesVersion: 1,
    rules:
      level === "high"
        ? {
            level: "high",
            reasons: ["Database migration."],
            hits: [
              {
                rule: "H1",
                level: "high",
                reason: "Database migration.",
                files: ["migrations/0003_notes.sql"],
              },
            ],
          }
        : { level: "low", reasons: [], hits: [] },
    model:
      level === "high"
        ? {
            status: "skipped_rules_high",
            reasons: ["The rules already classify this change as high"],
          }
        : { status: "classified", level: "low", reasons: ["Copy only."] },
    stats: { files: 1, additions: 3, deletions: 0, patchTruncated: false },
    classifiedAt: AT,
  });
}

function check(level: "low" | "high", headSha = HEAD): RiskGateCheck {
  const success = level === "low";
  return {
    schemaVersion: 1,
    name: "risk-gate",
    taskId: "T-0001",
    tenantId: "local",
    projectId: "demo",
    round: 1,
    headSha,
    baseBranch: "main",
    status: "completed",
    conclusion: success ? "success" : "action_required",
    risk: level,
    blockers: success ? [] : ["risk_high"],
    title: "t",
    summary: "s",
    completedAt: AT,
  };
}

function approval(headSha = HEAD): MergeDecision {
  return {
    schemaVersion: 1,
    taskId: "T-0001",
    decision: "approved",
    decidedBy: "operator",
    role: "operator",
    decidedAt: AT,
    headSha,
    risk: {
      final: "high",
      rules: "high",
      model: null,
      modelStatus: "skipped_rules_high",
      gate: "action_required",
    },
  };
}

function deps(tasks: TaskRecord[], files: Record<string, unknown>) {
  return {
    store: {
      get: async (tenantId: string, id: string) =>
        tasks.find((t) => t.task.tenantId === tenantId && t.task.id === id),
    },
    runLog: { readJson: async (_ref: unknown, path: string) => files[path] },
  };
}

const input = {
  tenantId: "local",
  projectId: "demo",
  branch: "factory/T-0001-notes",
  headSha: HEAD,
};

describe("evaluateMergeGate (O14)", () => {
  it("reads the task id from the branch name", () => {
    expect(taskIdOfBranch("factory/T-0007-add-notes-table")).toBe("T-0007");
    expect(taskIdOfBranch("factory/T-0007")).toBe("T-0007");
    expect(taskIdOfBranch("factory/notes")).toBeUndefined();
    expect(taskIdOfBranch("feature/T-0007-x")).toBeUndefined();
  });

  it("allows a cleared low-risk task (a successful check for this head)", async () => {
    const answer = await evaluateMergeGate(
      deps([record("T-0001")], {
        [RUN_PATHS.riskGate]: check("low"),
        [RUN_PATHS.risk]: risk("low"),
      }),
      input,
    );
    expect(answer).toEqual({
      allowed: true,
      taskId: "T-0001",
      branch: input.branch,
      headSha: HEAD,
    });
  });

  it("allows an approved high-risk task", async () => {
    const answer = await evaluateMergeGate(
      deps([record("T-0001")], {
        [RUN_PATHS.riskGate]: check("high"),
        [RUN_PATHS.risk]: risk("high"),
        [RUN_PATHS.decision]: approval(),
      }),
      input,
    );
    expect(answer.allowed).toBe(true);
  });

  it("refuses an uncleared task with the rule reasons, and an approval of another head", async () => {
    const files = { [RUN_PATHS.riskGate]: check("high"), [RUN_PATHS.risk]: risk("high") };
    const answer = await evaluateMergeGate(deps([record("T-0001")], files), input);
    expect(answer).toEqual({
      allowed: false,
      taskId: "T-0001",
      branch: input.branch,
      headSha: HEAD,
      why: "not_cleared",
      risk: "high",
      summary: "risk high, not approved",
      reasons: ["Database migration: migrations/0003_notes.sql"],
    });
    const stale = await evaluateMergeGate(
      deps([record("T-0001")], { ...files, [RUN_PATHS.decision]: approval(OTHER) }),
      input,
    );
    expect(stale).toMatchObject({ allowed: false, why: "not_cleared" });
    // A successful check for another head clears nothing.
    const moved = await evaluateMergeGate(
      deps([record("T-0001")], { [RUN_PATHS.riskGate]: check("low", OTHER) }),
      input,
    );
    expect(moved).toMatchObject({
      allowed: false,
      why: "not_classified",
      summary: "not classified yet",
    });
  });

  it("refuses an unknown task and a branch with no task id", async () => {
    expect(await evaluateMergeGate(deps([], {}), input)).toMatchObject({
      allowed: false,
      taskId: "T-0001",
      why: "unknown_task",
      summary: "unknown to this factory data folder",
    });
    const noId = await evaluateMergeGate(deps([], {}), { ...input, branch: "factory/notes" });
    expect(noId).toMatchObject({ allowed: false, why: "unknown_task" });
    expect("taskId" in noId).toBe(false);
  });

  it("refuses a task of another project, even when it is cleared", async () => {
    const answer = await evaluateMergeGate(
      deps([record("T-0001", "other")], { [RUN_PATHS.riskGate]: check("low") }),
      input,
    );
    expect(answer).toMatchObject({ allowed: false, why: "wrong_project" });
    expect(answer.allowed === false && answer.summary).toContain("other");
  });
});

describe("evaluateMergeGate for brain branches (milestone 5 O17)", () => {
  const brainInput = { ...input, branch: "factory/brain/T-0001" };
  function brainCheck(headSha: string, blockers: BrainGateCheck["blockers"] = []): BrainGateCheck {
    return {
      schemaVersion: 1,
      name: "brain-gate",
      taskId: "T-0001",
      tenantId: "local",
      projectId: "demo",
      headSha,
      baseBranch: "main",
      entryIds: ["E1"],
      files: ["brain/lessons/2026-12-07-T-0001-x.md"],
      status: "completed",
      conclusion: blockers.length === 0 ? "success" : "action_required",
      blockers,
      title: "t",
      summary: "s",
      completedAt: AT,
    };
  }
  const approvedBrain = (headSha: string): BrainChangeDecision => ({
    schemaVersion: 1,
    taskId: "T-0001",
    decision: "approved",
    decidedBy: "operator",
    role: "operator",
    decidedAt: AT,
    entryIds: ["E1"],
    headSha,
  });

  it("reads the task id of a brain branch", () => {
    expect(taskIdOfBrainBranch("factory/brain/T-0001")).toBe("T-0001");
    expect(taskIdOfBrainBranch("factory/T-0001-brain")).toBeUndefined();
    expect(taskIdOfBrainBranch("factory/brain/T-0001-x")).toBeUndefined();
  });

  it("clears an applied head for either actor", async () => {
    const factory = await evaluateMergeGate(
      deps([record("T-0001")], { [RUN_PATHS.brainGate]: brainCheck(HEAD) }),
      brainInput,
    );
    expect(factory).toEqual({
      allowed: true,
      taskId: "T-0001",
      branch: brainInput.branch,
      headSha: HEAD,
    });
    const operator = await evaluateMergeGate(
      deps([record("T-0001")], {
        [RUN_PATHS.brainGate]: brainCheck(HEAD, ["needs_approval"]),
        [RUN_PATHS.brainDecision]: approvedBrain(HEAD),
      }),
      brainInput,
    );
    expect(operator.allowed).toBe(true);
  });

  it("refuses a leftover head, a change that needs approval, and an unknown task", async () => {
    const leftover = await evaluateMergeGate(
      deps([record("T-0001")], {
        [RUN_PATHS.brainGate]: brainCheck(OTHER),
        [RUN_PATHS.brainDecision]: approvedBrain(OTHER),
      }),
      brainInput,
    );
    expect(leftover).toMatchObject({
      allowed: false,
      taskId: "T-0001",
      why: "not_cleared",
      summary: "brain change of T-0001, not approved",
    });
    const waiting = await evaluateMergeGate(
      deps([record("T-0001")], { [RUN_PATHS.brainGate]: brainCheck(HEAD, ["needs_approval"]) }),
      brainInput,
    );
    expect(waiting.allowed).toBe(false);
    const unknown = await evaluateMergeGate(deps([], {}), brainInput);
    expect(unknown).toMatchObject({ allowed: false, why: "unknown_task", taskId: "T-0001" });
  });
});
