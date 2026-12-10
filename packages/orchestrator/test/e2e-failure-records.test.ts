import {
  ENGINE_PERMISSION_RULE,
  type FailureRecord,
  FailureRecordSchema,
  type FailureStore,
  LeakError,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { fakeToolCalls } from "../../adapters/src/index.js";
import { HANDLERS } from "../src/driver.js";
import { FAILURES_FILE } from "../src/index.js";
import {
  analysis,
  autoMergeConfig,
  buildStep,
  COPY_CHANGE_FILES,
  changesRequested,
  failingFiles,
  finding,
  fixBuilder,
  fixFile,
  type Harness,
  makeHarness,
  normalized,
  passingFiles,
  point,
  ref,
  reviewerReply,
  simpleHandlers,
  spec,
  startTask,
  writeIn,
} from "./helpers.js";

// O14 and O15 (the parts that need no brain writer), milestone 5 design 5.1 to 5.4.

async function records(h: Harness, id: string): Promise<FailureRecord[]> {
  const text = (await h.runLog.readText(ref(h, id), FAILURES_FILE)) ?? "";
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => FailureRecordSchema.parse(JSON.parse(l)));
}

function defectNotices(h: Harness): string[] {
  return h.notifier.notices
    .filter((n) => n.level === "warn" && n.message.startsWith("Factory defect "))
    .map((n) => n.message);
}

async function notices(h: Harness, id: string): Promise<string[]> {
  const text = (await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "";
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { type: string; note?: string })
    .filter((e) => e.type === "notice")
    .map((e) => e.note ?? "");
}

const refusedRun = () => ({
  outcome: "invalid_output" as const,
  cause: "tool_refused" as const,
  structuredOutput: undefined,
  errors: ["the result has no structured output"],
  deniedToolCalls: [
    {
      tool: "StructuredOutput",
      ruleId: ENGINE_PERMISSION_RULE,
      reason: "the engine's permission mode refused this tool",
    },
  ],
});

const guardedBuilder = simpleHandlers(async (req) => {
  await fakeToolCalls(req, [
    { tool: "Bash", input: { command: "git push origin main" } },
    { tool: "Write", input: { file_path: "brain/decisions/0009-x.md", content: "x" } },
    { tool: "Bash", input: { command: "git status" } },
  ]);
  return buildStep(passingFiles(1))(req, 0);
});

/** A store whose every method fails. */
const brokenStore: FailureStore = {
  record: async () => {
    throw new Error("disk full");
  },
  pendingGuidance: async () => {
    throw new Error("disk full");
  },
  countBySignature: async () => {
    throw new Error("disk full");
  },
  markLearned: async () => {
    throw new Error("disk full");
  },
  list: async () => {
    throw new Error("disk full");
  },
};

describe("failure records (milestone 5 O14, O15)", { timeout: 180_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("a blocked analysis records its refusal and the failed step as defects, announced once per signature", async () => {
    h = await makeHarness({
      handlers: { normalizer: () => normalized(), "supervisor:analyze": refusedRun },
      failures: true,
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    const first = await records(h, id);
    expect(first.map((r) => [r.id, r.kind, r.class, r.classRule])).toEqual([
      [`${id}#1`, "tool_denied", "defect", "D1"],
      [`${id}#2`, "step_failed", "defect", "D1"],
    ]);
    expect(first[0]).toMatchObject({
      step: "analyze",
      machine: "supervisor",
      denied: [{ tool: "StructuredOutput", ruleId: ENGINE_PERMISSION_RULE, count: 1 }],
    });
    expect(first[1]).toMatchObject({
      step: "analyze",
      machine: "supervisor",
      cause: "tool_refused",
      result: "invalid_output",
    });
    expect(first[1]?.summary).toContain("Analysis round 1 failed");
    expect(defectNotices(h)).toHaveLength(2);
    expect(defectNotices(h)[0]).toBe(
      `Factory defect ${first[0]?.signature}: ${first[0]?.summary}. See apptoria failures`,
    );

    // The probe after a plain unblock fails the same way: counted, not announced again.
    await h.orchestrator.unblock(h.env.tenantId, id);
    await h.orchestrator.run(h.env.tenantId, id);
    const second = await records(h, id);
    expect(second).toHaveLength(4);
    expect(second[2]?.signature).toBe(first[0]?.signature);
    expect(second[3]?.signature).toBe(first[1]?.signature);
    expect(defectNotices(h)).toHaveLength(2);

    const store = h.failures as FailureStore;
    expect((await store.list(h.env.tenantId, {})).map((r) => r.id)).toHaveLength(4);
    expect(await store.countBySignature(h.env.tenantId, first[0]?.signature ?? "")).toEqual({
      records: 2,
      tasks: 1,
      projects: 1,
    });
    // Defects never reach learning.
    expect(
      await store.pendingGuidance({ tenantId: h.env.tenantId, projectId: "demo" }, 20),
    ).toEqual([]);
  });

  it("refused tool calls on a successful build are guidance records, and the build goes on", async () => {
    h = await makeHarness({ handlers: guardedBuilder, failures: true });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    const found = await records(h, id);
    expect(found.map((r) => [r.kind, r.class, r.classRule, r.denied[0]?.ruleId])).toEqual([
      ["tool_denied", "guidance", "G1", "B6"],
      ["tool_denied", "guidance", "G1", "B3"],
    ]);
    expect(found.every((r) => r.step === "build" && r.machine === "builder")).toBe(true);
    expect(found.every((r) => !r.summary.includes(h?.home ?? "#"))).toBe(true);
    expect(defectNotices(h)).toEqual([]);
    const pending = await (h.failures as FailureStore).pendingGuidance(
      { tenantId: h.env.tenantId, projectId: "demo" },
      20,
    );
    expect(pending.map((r) => r.id)).toEqual([`${id}#1`, `${id}#2`]);
  });

  it("a failed verification attempt is one verify_failed record", async () => {
    h = await makeHarness({
      handlers: simpleHandlers([buildStep(failingFiles(1)), buildStep(fixFile(1))]),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    const found = await records(h, id);
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      kind: "verify_failed",
      step: "verify",
      class: "guidance",
      classRule: "G2",
    });
    expect(found[0]?.summary).toMatch(/^The test check failed/);
  });

  it("an Operator rejection and a change request record one line per change, secrets masked", async () => {
    const secret = "sk-secret-value-0123456789";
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
      secrets: [secret],
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(await records(h, id)).toEqual([]);

    await h.orchestrator.rejectChange(h.env.tenantId, id, {
      decidedBy: "operator",
      comments: `Rename part1 to partOne everywhere.\n\nDo not log the key ${secret}.`,
    });
    const rejected = await records(h, id);
    expect(rejected.map((r) => [r.kind, r.class, r.classRule])).toEqual([
      ["operator_rejected", "guidance", "G3"],
      ["operator_rejected", "guidance", "G3"],
    ]);
    expect(rejected[1]?.summary).toContain("Do not log the key ***");
    expect(JSON.stringify(rejected)).not.toContain(secret);

    await h.orchestrator.run(h.env.tenantId, id);
    const after = await records(h, id);
    const requested = after.filter((r) => r.kind === "changes_requested");
    expect(requested).toHaveLength(1);
    expect(requested[0]).toMatchObject({
      step: "approve",
      machine: "securityReviewer",
      class: "guidance",
      classRule: "G3",
    });
    expect(requested[0]?.summary).toContain(`security critical: ${sec1.title}`);
  });

  it("a budget block is a limit record of class environment", async () => {
    h = await makeHarness({
      handlers: {
        normalizer: () => normalized(),
        "supervisor:analyze": () => ({
          structuredOutput: analysis([
            point("P1", { source: { kind: "user", quote: "greeting" } }),
          ]),
        }),
        "supervisor:plan": () => ({ structuredOutput: spec(2) }),
        builder: [buildStep(passingFiles(1), { costUsd: 0.5 }), buildStep(passingFiles(2))],
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper", { budgetUsd: 0.53 });
    expect(record.state).toBe("blocked");
    const found = await records(h, id);
    expect(found.map((r) => [r.kind, r.step, r.class, r.classRule])).toEqual([
      ["limit", "building", "environment", "E3"],
    ]);
    expect(found[0]?.summary).toBe(
      "Budget exhausted: spent $0.53 of $0.53. Nothing done so far is lost. Run: apptoria resume T-0001 --add-budget 0.50",
    );
  });

  it("a refused automatic merge is a merge_refused record", async () => {
    h = await makeHarness({
      config: autoMergeConfig(),
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
    });
    writeIn(h.repo, "README.md", "# Edited by hand\n");
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("human_review");
    const found = await records(h, id);
    expect(found.map((r) => [r.kind, r.class, r.classRule])).toEqual([
      ["merge_refused", "environment", "E3"],
    ]);
    expect(found[0]?.summary).toMatch(/^Merge refused \(dirty\): /);
  });

  it("a leak block records the rules only", async () => {
    h = await makeHarness({ handlers: simpleHandlers([]) });
    const original = HANDLERS.queued;
    if (!original) throw new Error("no queued handler");
    HANDLERS.queued = async () => {
      throw new LeakError([
        {
          rule: "brain_path",
          match: "brain/decisions/0004-x.md",
          index: 0,
          excerpt: "secret text",
        },
      ]);
    };
    try {
      const { id, record } = await startTask(h, "Add a greeting helper");
      expect(record.state).toBe("blocked");
      const found = await records(h, id);
      expect(found.map((r) => [r.kind, r.step, r.class, r.classRule])).toEqual([
        ["leak_blocked", "queued", "defect", "D5"],
      ]);
      expect(found[0]?.summary).toContain("brain_path");
      expect(JSON.stringify(found)).not.toContain("secret text");
      expect(JSON.stringify(found)).not.toContain("0004-x");
      expect(defectNotices(h)).toHaveLength(1);
    } finally {
      HANDLERS.queued = original;
    }
  });

  it("a failing store never fails the step: the run folder is written and one notice per error", async () => {
    h = await makeHarness({ handlers: guardedBuilder, failures: brokenStore });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect((await records(h, id)).map((r) => r.kind)).toEqual(["tool_denied", "tool_denied"]);
    const index = (await notices(h, id)).filter((n) => n.startsWith("Failure index not updated"));
    expect(index.length).toBeGreaterThanOrEqual(2);
    expect(index[0]).toBe("Failure index not updated: disk full");
  });
});
