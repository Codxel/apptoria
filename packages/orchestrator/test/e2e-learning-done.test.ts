import { BrainDecisionSchema, findLeaksIn, type SupervisorAnalyzeOutput } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler, FakeHandlers } from "../../adapters/src/index.js";
import {
  analysis,
  buildStep,
  FABLE,
  git,
  type Harness,
  makeHarness,
  OPUS,
  point,
  readJson,
  ref,
  ScriptedChannel,
  simpleHandlers,
  startTask,
  writerReply,
} from "./helpers.js";
import {
  ANSWER_JSON_FILE,
  askingHandlers,
  copyChange,
  DECISION_TITLE,
  decisionEntry,
  expectNoLearningBlock,
  expectOnlyAutoEntries,
  LESSON_GUIDANCE,
  learningConfig,
  lessonEntry,
  proposalOf,
  refusedPushBuilder,
  STORAGE_QUESTION,
} from "./learning-helpers.js";

/**
 * The milestone 5 Done criterion in tests (O1, its control O2, and the guidance part of O3): a
 * decision settled in one task is recorded and respected by the next task without being asked
 * again; a lesson learned in one task reaches the next task's builder.
 */

const OPERATOR = "operator";
const DECISION_PATH = "brain/decisions/0001-notes-are-stored-in-one-json-file.md";
const TASK_2 = "Let me delete a note";

/** Task 2's analysis: no question, the storage point resolved with the recorded decision. */
function resolvedWithTheBrain(): SupervisorAnalyzeOutput {
  return analysis([
    point("P1", {
      topic: "screens",
      statement: "A note can be deleted.",
      resolution: "Each note has a delete button.",
      source: { kind: "user", quote: "delete a note" },
    }),
    point("P2", {
      topic: "data",
      statement: "Notes are stored in one JSON file.",
      resolution: "Deleting a note rewrites the JSON file.",
      source: { kind: "brain", layer: "project", path: DECISION_PATH },
    }),
  ]);
}

function doneHandlers(): FakeHandlers {
  const builder: FakeHandler = (req, i) => buildStep(copyChange(req.taskId))(req, i);
  const asking = askingHandlers(builder);
  const analyze = asking["supervisor:analyze"] as FakeHandler;
  return {
    ...asking,
    "supervisor:analyze": (req, i) =>
      req.taskId === "T-0002" ? { structuredOutput: resolvedWithTheBrain() } : analyze(req, i),
    brainWriter: (req) =>
      req.taskId === "T-0001"
        ? writerReply([decisionEntry({ kind: "answer", ref: "R1/Q1" })])
        : writerReply(),
  };
}

describe("the Done criterion of milestone 5", { timeout: 180_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    if (h) {
      await expectOnlyAutoEntries(h);
      await expectNoLearningBlock(h);
      await h.dispose();
    }
    h = undefined;
  });

  async function settleTask1(harness: Harness) {
    const first = await startTask(harness, "Add notes to the app");
    expect(first.record.state).toBe("done");
    expect(first.record.note).toBe(
      "Merged; 1 decision waits for your approval: apptoria brain show T-0001",
    );
    const proposal = await proposalOf(harness, first.id);
    expect(proposal.entries).toHaveLength(1);
    expect(proposal.entries[0]).toMatchObject({
      kind: "decision",
      level: "approval",
      status: "pending_approval",
      evidence: [{ kind: "answer", ref: "R1/Q1" }],
    });
    // The default branch has the task's merge on top and no brain commit.
    expect(git(harness.repo, "log", "-1", "--format=%s", "main")).toMatch(/^Merge T-0001: /);
    return first.id;
  }

  it("O1: a decision settled in task 1 is approved, recorded, and respected by task 2", async () => {
    h = await makeHarness({
      config: learningConfig(),
      failures: true,
      channel: new ScriptedChannel([ANSWER_JSON_FILE]),
      handlers: doneHandlers(),
    });
    const id1 = await settleTask1(h);

    const applied = await h.orchestrator.applyBrain(h.env.tenantId, id1, { decidedBy: OPERATOR });
    expect(applied).toMatchObject({ status: "applied", paths: { E1: DECISION_PATH } });
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe("Merge project notes from T-0001");
    const file = git(h.repo, "show", `main:${DECISION_PATH}`);
    expect(file).toContain(`# 0001. ${DECISION_TITLE}`);
    expect(file).toContain("- Status: accepted");
    expect(file).toContain("approved by the Operator");
    expect(file).toContain(
      `- Question: "${STORAGE_QUESTION}" Answer (operator): "In one JSON file"`,
    );
    const decision = BrainDecisionSchema.parse(await readJson(h, id1, "07-learning/decision.json"));
    expect(decision).toMatchObject({ decision: "approved", decidedBy: OPERATOR, role: "operator" });

    // Task 2 is not asked again: the decision is in the prompt and resolves the point.
    const second = await startTask(h, TASK_2);
    expect(second.record.state).toBe("done");
    const analyze = h.runner.requests.filter((r) => r.taskId === "T-0002" && r.mode === "analyze");
    expect(analyze).toHaveLength(1);
    const system =
      analyze[0]?.systemPrompt.kind === "custom"
        ? analyze[0].systemPrompt.text
        : (analyze[0]?.systemPrompt.append ?? "");
    expect(system).toContain(
      `project | ${DECISION_PATH} | accepted | storage, notes | ${DECISION_TITLE}: Notes are stored in one JSON file`,
    );
    expect(h.channel.questionnaires.filter((q) => q.taskId === "T-0002")).toEqual([]);
    const internal =
      (await h.runLog.readText(ref(h, second.id), "00-analysis/plan.internal.md")) ?? "";
    expect(internal).toContain(`Resolved with the brain: project: ${DECISION_PATH}`);
    const plan = (await h.runLog.readText(ref(h, second.id), "00-analysis/plan.md")) ?? "";
    expect(findLeaksIn(plan, { extraTerms: [FABLE, OPUS], requesterText: TASK_2 })).toEqual([]);
  });

  it("O2: without the approval the same task 2 fails validation", async () => {
    h = await makeHarness({
      config: learningConfig(),
      failures: true,
      channel: new ScriptedChannel([ANSWER_JSON_FILE]),
      handlers: doneHandlers(),
    });
    await settleTask1(h);
    const second = await startTask(h, TASK_2);
    expect(second.record.state).toBe("blocked");
    expect(second.record.note).toContain(`${DECISION_PATH}, which does not exist`);
    expect(
      h.runner.requests.filter((r) => r.taskId === "T-0002" && r.mode === "analyze"),
    ).toHaveLength(2);
  });

  it("O3: the lesson learned in task 1 is in the guidance of task 2's builder", async () => {
    h = await makeHarness({
      config: learningConfig(),
      failures: true,
      handlers: {
        ...simpleHandlers((req, i) =>
          req.taskId === "T-0001"
            ? refusedPushBuilder(req, i)
            : buildStep(copyChange(req.taskId))(req, i),
        ),
        brainWriter: (req) =>
          req.taskId === "T-0001" ? writerReply([lessonEntry("T-0001#1")]) : writerReply(),
      },
    });
    const first = await startTask(h, "Change the welcome text");
    expect(first.record.note).toBe("Merged; recorded 1 lesson");
    const path = (await proposalOf(h, first.id)).entries[0]?.applied?.path ?? "";
    const second = await startTask(h, "Change the welcome text again");
    expect(second.record.state).toBe("done");
    const builder = h.runner.requests.find((r) => r.taskId === "T-0002" && r.machine === "builder");
    const system =
      builder?.systemPrompt.kind === "custom"
        ? builder.systemPrompt.text
        : (builder?.systemPrompt.append ?? "");
    expect(system).toContain("### Guidance from earlier work on this product");
    expect(system).toContain(`- project | ${path} | ${LESSON_GUIDANCE.split(". ")[0]}.`);
    expect(system).toContain("1 lesson: find it with brain_search (tag or words)");
    // Reviewers get no builder lesson; the risk classifier gets no guidance at all.
    const reviewer = h.runner.requests.find(
      (r) => r.taskId === "T-0002" && r.machine === "codeReviewer",
    );
    expect(JSON.stringify(reviewer?.systemPrompt)).not.toContain("### Guidance");
    const classifier = h.runner.requests.find(
      (r) => r.taskId === "T-0002" && r.machine === "riskClassifier",
    );
    expect(JSON.stringify(classifier?.systemPrompt)).not.toContain("### Guidance");
  });
});
