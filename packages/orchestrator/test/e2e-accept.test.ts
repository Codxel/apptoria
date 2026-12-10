import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CiReportSchema,
  OperatorAcceptedFileSchema,
  OperatorInstructionSchema,
  VerdictSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { AcceptRefusedError } from "../src/index.js";
import {
  buildStep,
  changesRequested,
  finding,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  reviewerReply,
  simpleHandlers,
  startTask,
  testConfig,
} from "./helpers.js";

/** Milestone 8 design items 3, 4, and 5: Operator decisions, `accept`, and a fix with no change. */

const CODE1 = () => finding("code", 1, "high", { category: "naming" });
const FIX_CODE1 = [{ findingId: "CODE-1", instruction: "Rename the helper." }];
const MODEL_STEPS = ["builder", "securityReviewer", "codeReviewer", "uxReviewer", "uiReviewer"];

const modelCalls = (h: Harness) =>
  h.runner.requests.filter((r) => MODEL_STEPS.includes(r.machine) || r.machine === "approver")
    .length;

function eventTypes(h: Harness, id: string): string[] {
  const text = readFileSync(join(h.env.runsDir, id, "events.jsonl"), "utf8");
  return text
    .trim()
    .split("\n")
    .map((l) => (JSON.parse(l) as { type: string }).type);
}

describe("end-to-end accept and Operator decisions (milestone 8 items 3 to 5)", {
  timeout: 180_000,
}, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });

  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }

  it("accepts the finding of a blocked task and moves on with no builder, reviewer, or approver call", async () => {
    const h = await harness({
      config: testConfig({ maxApprovalRounds: 1 }),
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        codeReviewer: () => reviewerReply([CODE1()]),
        approver: () => changesRequested(FIX_CODE1),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toMatch(/^1 review rounds without approval/);
    const before = modelCalls(h);

    const result = await h.orchestrator.acceptFindings(h.env.tenantId, id, {
      findingIds: ["CODE-1"],
      reason: "The name follows the product glossary.",
      acceptedBy: h.env.operator,
    });
    expect(result).toMatchObject({ round: 1, moved: true, remaining: [], already: [] });
    expect(result.record.state).toBe("reviewing");

    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    expect(modelCalls(h)).toBe(before);

    const verdict = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.json"));
    expect(verdict).toMatchObject({ decision: "approve", decidedBy: "rule", changes: [] });
    expect(verdict.reasoning).toContain("Accepted by the Operator");
    expect(verdict.reasoning).toContain("CODE-1");
    expect(
      VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.approver.json")),
    ).toMatchObject({ decision: "changes_requested", decidedBy: "approver" });
    const accepted = OperatorAcceptedFileSchema.parse(
      await readJson(h, id, "05-approve/operator-accepted.json"),
    );
    expect(accepted).toEqual([
      expect.objectContaining({
        findingId: "CODE-1",
        reason: "The name follows the product glossary.",
        acceptedBy: h.env.operator,
        round: 1,
        reviewer: "code",
        severity: "high",
        category: "naming",
      }),
    ]);
    expect(eventTypes(h, id)).toContain("operator.accepted_finding");

    // Accepting again records nothing new.
    await expect(
      h.orchestrator.acceptFindings(h.env.tenantId, id, {
        findingIds: ["CODE-1"],
        reason: "Again.",
        acceptedBy: h.env.operator,
      }),
    ).resolves.toMatchObject({ accepted: [], already: ["CODE-1"], moved: false });
  });

  it("refuses a critical security finding and an unknown id, and writes nothing", async () => {
    const h = await harness({
      config: testConfig({ maxApprovalRounds: 1 }),
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        securityReviewer: () => reviewerReply([finding("security", 1, "critical")]),
        approver: () =>
          changesRequested([{ findingId: "SEC-1", instruction: "Parameterize the query." }]),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    const accept = (findingIds: string[]) =>
      h.orchestrator.acceptFindings(h.env.tenantId, id, {
        findingIds,
        reason: "Fine.",
        acceptedBy: h.env.operator,
      });
    await expect(accept(["SEC-1"])).rejects.toThrow(AcceptRefusedError);
    await expect(accept(["SEC-1"])).rejects.toThrow(/apptoria reject --comments/);
    await expect(accept(["CODE-9"])).rejects.toThrow(/Not a finding of review round 1: CODE-9/);
    expect(await readJson(h, id, "05-approve/operator-accepted.json")).toBeUndefined();
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("blocked");
  });

  it("keeps a task blocked while other changes are open and leaves accepted ones out of the fix", async () => {
    const h = await harness({
      config: testConfig({ maxApprovalRounds: 1 }),
      handlers: {
        ...simpleHandlers([buildStep(passingFiles(1)), buildStep({ "fix.txt": "fixed\n" })]),
        securityReviewer: [
          () => reviewerReply([finding("security", 1, "high")]),
          () => reviewerReply(),
        ],
        codeReviewer: [
          () => reviewerReply([CODE1(), finding("code", 2, "low", { title: "Long line" })]),
          () => reviewerReply(),
        ],
        approver: () =>
          changesRequested([
            { findingId: "SEC-1", instruction: "Validate the input." },
            ...FIX_CODE1,
          ]),
      },
    });
    const { id } = await startTask(h, "Add a greeting helper");
    const result = await h.orchestrator.acceptFindings(h.env.tenantId, id, {
      findingIds: ["CODE-1"],
      reason: "Intended.",
      acceptedBy: h.env.operator,
    });
    expect(result).toMatchObject({ moved: false, remaining: ["SEC-1"] });
    expect(result.record.state).toBe("blocked");

    await h.orchestrator.unblock(h.env.tenantId, id);
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    const fix = h.runner.requests.filter((r) => r.machine === "builder")[1];
    const fixes = /<review_fixes>([\s\S]*?)<\/review_fixes>/.exec(fix?.prompt ?? "")?.[1] ?? "";
    expect(fixes).toContain("SEC-1");
    expect(fixes).not.toContain("CODE-1");
    // Item 3: the low finding is shown as "also noted".
    expect(fix?.prompt).toMatch(
      /<also_noted>\n- CODE-2 src\/part1\.mjs: Long line\n<\/also_noted>/,
    );
  });

  it("moves a task blocked by a fix round with no commit on, once the finding is accepted", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers([
          buildStep(passingFiles(1)),
          buildStep({}, { commit: false }),
          buildStep({}, { commit: false }),
          buildStep({}, { commit: false }),
        ]),
        codeReviewer: () => reviewerReply([CODE1()]),
        approver: () => changesRequested(FIX_CODE1),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("No commit since this increment started");
    const before = modelCalls(h);

    const result = await h.orchestrator.acceptFindings(h.env.tenantId, id, {
      findingIds: ["CODE-1"],
      reason: "The current name is right.",
      acceptedBy: h.env.operator,
    });
    expect(result.moved).toBe(true);
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    expect(modelCalls(h)).toBe(before);
    expect(VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.json"))).toMatchObject({
      decision: "approve",
      decidedBy: "rule",
    });
    const run = (await readJson(h, id, "run.json")) as { fixRound?: number; reviewRound?: number };
    expect(run.fixRound).toBeUndefined();
    expect(run.reviewRound).toBe(1);
  });

  it("passes a fix round with no commit after an Operator decision, and reviewers and the approver see it", async () => {
    const instruction = "CODE-1 is intended: keep the current name.";
    const h = await harness({
      config: testConfig({ maxApprovalRounds: 1 }),
      handlers: {
        ...simpleHandlers([buildStep(passingFiles(1)), buildStep({}, { commit: false })]),
        codeReviewer: [() => reviewerReply([CODE1()]), () => reviewerReply()],
        approver: () => changesRequested(FIX_CODE1),
      },
    });
    const { id } = await startTask(h, "Add a greeting helper");
    await h.orchestrator.unblock(h.env.tenantId, id, instruction);

    const lines = readFileSync(join(h.env.runsDir, id, "operator-instructions.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => OperatorInstructionSchema.parse(JSON.parse(l)));
    expect(lines).toEqual([
      expect.objectContaining({ text: instruction, from: "approving", afterVerdict: 1 }),
    ]);

    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    const report = CiReportSchema.parse(await readJson(h, id, "03-verify/R1-a1/ci-report.json"));
    expect(report.passed).toBe(true);
    expect(report.noChange).toBe(true);
    expect(report.noChangeReason).toContain("settled by the Operator decision");
    expect(report.checks.find((c) => c.name === "commit")?.status).toBe("passed");

    // Milestone 8 item 17: the verdict named CODE-1, so code reviews again; security carries.
    const round2 = h.runner.requests.filter(
      (r) => r.machine === "codeReviewer" && r.prompt.includes("review round 2"),
    );
    expect(
      h.runner.requests.filter(
        (r) => r.machine === "securityReviewer" && r.prompt.includes("review round 2"),
      ),
    ).toHaveLength(0);
    expect(round2).toHaveLength(1);
    expect(round2[0]?.prompt).toContain("<operator_decisions>");
    expect(round2[0]?.prompt).toContain(instruction);
  });

  it("still fails a fix round with no commit when nothing covers the changes", async () => {
    const h = await harness({
      config: testConfig({ maxApprovalRounds: 1, maxCiAttempts: 1 }),
      handlers: {
        ...simpleHandlers([buildStep(passingFiles(1)), buildStep({}, { commit: false })]),
        codeReviewer: () => reviewerReply([CODE1()]),
        approver: () => changesRequested(FIX_CODE1),
      },
    });
    const { id } = await startTask(h, "Add a greeting helper");
    await h.orchestrator.unblock(h.env.tenantId, id);
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("blocked");
    expect(final.note).toContain("No commit since this increment started");
    const report = CiReportSchema.parse(await readJson(h, id, "03-verify/R1-a1/ci-report.json"));
    expect(report.noChange).toBeUndefined();
  });

  it("records an acceptance at human_review without moving the task", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        codeReviewer: () => reviewerReply([finding("code", 1, "low")]),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    const result = await h.orchestrator.acceptFindings(h.env.tenantId, id, {
      findingIds: ["CODE-1"],
      reason: "Minor.",
      acceptedBy: h.env.operator,
    });
    expect(result).toMatchObject({ moved: false, accepted: [{ findingId: "CODE-1" }] });
    expect(result.record.state).toBe("human_review");
  });
});
