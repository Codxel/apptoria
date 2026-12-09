import { existsSync } from "node:fs";
import { OperatorDecisionSchema, RunStateSchema, VerdictSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { isLastRoundOfCycle, NOTHING_TO_RECORD, reviewSummary } from "../src/index.js";
import {
  buildStep,
  changesRequested,
  finding,
  fixBuilder,
  git,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  reviewerReply,
  simpleHandlers,
  startTask,
  stateSequence,
  writeIn,
} from "./helpers.js";

const OPERATOR = "operator";
const COMMENTS = "Rename part1 to partOne everywhere.\n\nAdd a test for a negative number.\n  \n\n";

async function runState(h: Harness, id: string) {
  return RunStateSchema.parse(await readJson(h, id, "run.json"));
}

describe("isLastRoundOfCycle", () => {
  it("counts rounds from the cycle base", () => {
    expect(isLastRoundOfCycle(3, undefined, 3)).toBe(true);
    expect(isLastRoundOfCycle(3, 2, 3)).toBe(false);
    expect(isLastRoundOfCycle(5, 2, 3)).toBe(true);
    expect(isLastRoundOfCycle(2, 0, 1)).toBe(true);
  });
});

describe("Operator decisions end to end (milestone 3 D1)", { timeout: 180_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("approve from human_review merges into main, removes the worktree and branch, and reaches done", async () => {
    h = await makeHarness({ handlers: simpleHandlers(buildStep(passingFiles(1))) });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(/^Risk medium: .*Waiting for your review\. Branch factory\//);
    const ws = (await runState(h, id)).workspace;
    if (!ws) throw new Error("no workspace");
    const head = git(h.repo, "rev-parse", ws.branch);

    const summary = await reviewSummary({ ...h, pathExists: existsSync }, h.env.tenantId, id, {
      patch: true,
    });
    expect(summary).toMatchObject({
      branch: ws.branch,
      headSha: head,
      risk: { final: "medium", rules: { level: "medium" }, model: { status: "classified" } },
      gate: { conclusion: "action_required", blockers: ["risk_medium", "auto_merge_off"] },
      backlogCount: 0,
    });
    expect(summary.diff?.files.map((f) => f.path).sort()).toEqual([
      "src/part1.mjs",
      "test/part1.test.mjs",
    ]);
    expect(summary.diff?.patch).toContain("part1");
    expect(summary.rounds).toHaveLength(1);
    expect(summary.rounds[0]?.verdict).toMatchObject({ decision: "approve", decidedBy: "rule" });

    const result = await h.orchestrator.approveChange(h.env.tenantId, id, {
      decidedBy: OPERATOR,
      comments: "Looks good.",
    });
    expect(result.status).toBe("merged");
    if (result.status === "refused" || result.status === "syncing") throw new Error("refused");
    expect(result.record.state).toBe("merged");
    expect(result.baseBranch).toBe("main");

    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("done");
    expect((await stateSequence(h, id)).slice(-5)).toEqual([
      "risk",
      "human_review",
      "merged",
      "learning",
      "done",
    ]);

    // The default branch has a merge commit whose second parent is the reviewed head.
    expect(git(h.repo, "rev-parse", "main")).toBe(result.mergeSha);
    expect(git(h.repo, "rev-parse", "main^2")).toBe(head);
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe(
      `Merge ${id}: Add a greeting helper`,
    );
    expect(git(h.repo, "status", "--porcelain")).toBe("");
    expect(existsSync(ws.path)).toBe(false);
    expect(git(h.repo, "branch", "--list", ws.branch)).toBe("");

    const decision = OperatorDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"));
    expect(decision).toMatchObject({
      decision: "approved",
      decidedBy: OPERATOR,
      role: "operator",
      headSha: head,
      comments: "Looks good.",
      risk: {
        final: "medium",
        rules: "medium",
        model: "low",
        modelStatus: "classified",
        gate: "action_required",
      },
      merge: { baseBranch: "main", mergeSha: result.mergeSha, strategy: "merge_commit" },
    });
    const lines =
      (await h.runLog.readText(
        { tenantId: h.env.tenantId, taskId: id },
        "06-risk/decisions.jsonl",
      )) ?? "";
    expect(lines.trim().split("\n")).toHaveLength(2);
    const events =
      (await h.runLog.readText({ tenantId: h.env.tenantId, taskId: id }, "events.jsonl")) ?? "";
    expect(events).toContain(NOTHING_TO_RECORD);

    // A decided task is not at risk any more.
    await expect(
      h.orchestrator.approveChange(h.env.tenantId, id, { decidedBy: OPERATOR }),
    ).rejects.toThrow(/not waiting for your review/);
  });

  it("refuses an approve when the branch moved after the review, and changes nothing", async () => {
    h = await makeHarness({ handlers: simpleHandlers(buildStep(passingFiles(1))) });
    const { id } = await startTask(h, "Add a greeting helper");
    const ws = (await runState(h, id)).workspace;
    if (!ws) throw new Error("no workspace");
    writeIn(ws.path, "late.txt", "added after the review\n");
    git(ws.path, "add", "-A");
    git(ws.path, "commit", "-m", "chore: late change");
    const mainBefore = git(h.repo, "rev-parse", "main");
    const eventsBefore = (await h.store.events(h.env.tenantId, id)).length;

    const result = await h.orchestrator.approveChange(h.env.tenantId, id, {
      decidedBy: OPERATOR,
    });
    expect(result).toMatchObject({ status: "refused", reason: "branch_moved" });
    expect(result.record.state).toBe("human_review");
    expect(result.record.note).toMatch(/^Approve refused \(branch_moved\): /);
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    expect(existsSync(ws.path)).toBe(true);
    expect(await readJson(h, id, "06-risk/decision.json")).toBeUndefined();
    expect(await h.store.events(h.env.tenantId, id)).toHaveLength(eventsBefore);
  });

  it("reject sends the change back with an Operator verdict; cycleBase starts a fresh cycle", async () => {
    const sec1 = finding("security", 1, "critical");
    h = await makeHarness({
      handlers: {
        ...simpleHandlers([buildStep(passingFiles(1)), fixBuilder(), fixBuilder()]),
        securityReviewer: [
          () => reviewerReply(),
          () => reviewerReply([sec1]),
          () => reviewerReply(),
        ],
        codeReviewer: [() => reviewerReply(), () => reviewerReply(), () => reviewerReply()],
        approver: () =>
          changesRequested([{ findingId: "SEC-1", instruction: "Fix the security finding." }]),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");

    const sent = await h.orchestrator.rejectChange(h.env.tenantId, id, {
      decidedBy: OPERATOR,
      comments: COMMENTS,
    });
    expect(sent.state).toBe("building");
    expect(await runState(h, id)).toMatchObject({
      reviewRound: 2,
      fixRound: 2,
      attempt: 1,
      cycleBase: 2,
    });
    const v2 = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-2.json"));
    expect(v2).toMatchObject({
      round: 2,
      decision: "changes_requested",
      decidedBy: "operator",
      changes: [
        { instruction: "Rename part1 to partOne everywhere." },
        { instruction: "Add a test for a negative number." },
      ],
    });
    expect(v2.changes.every((c) => c.findingId === undefined)).toBe(true);
    expect(
      OperatorDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json")),
    ).toMatchObject({
      decision: "changes_requested",
      comments: COMMENTS.trim(),
      risk: { final: "medium", gate: "action_required" },
    });

    // Round 3 would trip a 3-round limit without cycleBase; it requests changes and a fix runs.
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    expect(final.note).toMatch(/^Risk medium: /);
    expect((await stateSequence(h, id)).slice(5)).toEqual([
      "reviewing",
      "approving",
      "risk",
      "human_review",
      "building",
      "verifying",
      "reviewing",
      "approving",
      "building",
      "verifying",
      "reviewing",
      "approving",
      "risk",
      "human_review",
    ]);

    const builders = h.runner.requests.filter((r) => r.machine === "builder");
    expect(builders).toHaveLength(3);
    expect(builders[1]?.prompt).toContain("Rename part1 to partOne everywhere.");
    expect(builders[1]?.prompt).toContain("Add a test for a negative number.");
    expect(builders[1]?.prompt).toContain('"source": "operator"');
    expect(await readJson(h, id, "02-build/R2-a1/input.json")).toMatchObject({
      incrementId: "R2",
      fixRound: 2,
      verdict: "05-approve/verdict-2.json",
    });

    // Round 3 ran every applicable reviewer fresh (nothing carried from the Operator's round).
    for (const kind of ["security", "code"]) {
      expect(await readJson(h, id, `04-review/round-3/${kind}/review.json`)).toMatchObject({
        round: 3,
        status: "completed",
      });
    }
    // The approver of round 3 sees the Operator's verdict among the previous verdicts, and the
    // round counts as the first of the new cycle.
    const approver = h.runner.requests.find((r) => r.machine === "approver");
    expect(approver?.prompt).toContain("Rename part1 to partOne everywhere.");
    expect(approver?.prompt).toContain("(1 of 3 in this review cycle)");
    expect(VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-3.json"))).toMatchObject({
      decision: "changes_requested",
      decidedBy: "approver",
    });
  });

  it("reject needs comments and a task waiting for review", async () => {
    h = await makeHarness({ handlers: simpleHandlers(buildStep(passingFiles(1))) });
    const { id } = await startTask(h, "Add a greeting helper");
    await expect(
      h.orchestrator.rejectChange(h.env.tenantId, id, { decidedBy: OPERATOR, comments: "  \n\n " }),
    ).rejects.toThrow(/needs comments/);
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("human_review");
    await h.orchestrator.cancel(h.env.tenantId, id, OPERATOR);
    await expect(
      h.orchestrator.rejectChange(h.env.tenantId, id, { decidedBy: OPERATOR, comments: "x" }),
    ).rejects.toThrow(/not waiting for your review/);
  });
});
