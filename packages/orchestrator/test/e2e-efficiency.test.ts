import {
  type FactoryConfig,
  LightRecordSchema,
  PlanAdjustRecordSchema,
  type PreviewConfig,
  RunStateSchema,
  SpecSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler, FakeHandlers } from "../../adapters/src/index.js";
import {
  analysis,
  builderOutput,
  buildStep,
  changesRequested,
  finding,
  type Harness,
  makeHarness,
  passingFiles,
  point,
  question,
  readJson,
  ref,
  reviewerReply,
  ScriptedChannel,
  simpleHandlers,
  spec,
  startTask,
  stateSequence,
  testConfig,
} from "./helpers.js";

/**
 * Milestone 8 work package 3: the budget reserve (item 15), the resumed and carried review
 * rounds (items 16 and 17), the light path (item 18), and the bounded adjust (item 20), each
 * run through the handlers with the fake engine.
 */

const UI_FILES = { "public/index.html": "<!doctype html>\n<title>Greeting</title>\n" };
const UI_FIX = { "public/index.html": "<!doctype html>\n<title>Greeting</title>\n<h1>Hi</h1>\n" };

/** The harness config with the real step reserves (item 15 on). */
function reserveConfig(): FactoryConfig {
  const { budget: _budget, ...rest } = testConfig();
  return rest as FactoryConfig;
}

function lightConfig(): FactoryConfig {
  return { ...testConfig(), supervisor: { lightPath: true } };
}

const requestsOf = (h: Harness, machine: string, mode?: string) =>
  h.runner.requests.filter((r) => r.machine === machine && (mode === undefined || r.mode === mode));

async function notices(h: Harness, id: string): Promise<string[]> {
  const text =
    (await h.runLog.readText({ tenantId: h.env.tenantId, taskId: id }, "events.jsonl")) ?? "";
  return text
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { type: string; note?: string })
    .filter((e) => e.type === "notice")
    .map((e) => e.note ?? "");
}

describe("milestone 8 efficiency (work package 3)", { timeout: 300_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });
  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }

  it("item 15: blocks before the build when the reserve does not fit, shows the command, and loses no work", async () => {
    const h = await harness({
      handlers: simpleHandlers(buildStep(passingFiles(1))),
      config: reserveConfig(),
    });
    const { id, record } = await startTask(h, "Add a greeting helper", { budgetUsd: 2.5 });
    expect(record.state).toBe("blocked");
    expect(record.note).toMatch(
      /^Budget reserve: the next step \(build\) needs about \$3\.00 and \$2\.\d\d is left\. Nothing done so far is lost\. Run: apptoria resume T-0001 --add-budget 3\.00 \(about what the rest of the task needs\)$/,
    );
    // The block came before the step: no builder call, the plan stays.
    expect(requestsOf(h, "builder")).toHaveLength(0);
    expect(SpecSchema.parse(await readJson(h, id, "01-spec/spec.json")).increments).toHaveLength(1);
    const run = (await readJson(h, id, "run.json")) as { blockedFrom?: string };
    expect(run.blockedFrom).toBe("building");

    await h.orchestrator.addBudget(h.env.tenantId, id, 1, "operator");
    await h.orchestrator.unblock(h.env.tenantId, id);
    const done = await h.orchestrator.run(h.env.tenantId, id);
    expect(done.state).toBe("human_review");
    // Nothing before the block ran again.
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(1);
    expect(requestsOf(h, "builder")).toHaveLength(1);
  });

  it("item 15: the review round reserves the sum of the reviewers that will run", async () => {
    const h = await harness({
      handlers: simpleHandlers(buildStep({ ...passingFiles(1), ...UI_FILES })),
      config: {
        ...reserveConfig(),
        budget: { stepReserveUsd: { analysis: 0.01, plan: 0.01, build: 0.01 } },
      },
    });
    // Four reviewers reserve 4 x 0.35 = 1.40.
    const { record } = await startTask(h, "Add a greeting helper", { budgetUsd: 1.2 });
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("the next step (4 reviewer steps) needs about $1.40");
    expect(record.note).toContain("apptoria resume T-0001 --add-budget 1.50");
    expect(requestsOf(h, "securityReviewer")).toHaveLength(0);
  });

  it("item 16: a resumed review round reuses the finished reviews and runs only the missing one", async () => {
    const fail: FakeHandler = () => ({
      outcome: "error",
      cause: "unknown",
      structuredOutput: undefined,
      errors: ["ui reviewer crashed"],
    });
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep({ ...passingFiles(1), ...UI_FILES })),
        uiReviewer: [fail, fail, () => reviewerReply()],
      },
      config: reserveConfig(),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    await h.orchestrator.unblock(h.env.tenantId, id);
    expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("human_review");
    expect(requestsOf(h, "securityReviewer")).toHaveLength(1);
    expect(requestsOf(h, "uxReviewer")).toHaveLength(1);
    expect(requestsOf(h, "codeReviewer")).toHaveLength(1);
    expect(requestsOf(h, "uiReviewer")).toHaveLength(3);
    expect(await notices(h, id)).toContain(
      "Review round 1: runs ui; reuses the finished security, ux, code",
    );
  });

  it("item 17: round 2 carries security forward for a UI-only fix", async () => {
    const fix = buildStep(UI_FIX, {
      commit: "fix(T-0001): address review findings",
      output: {
        ...builderOutput,
        summary: "Fixed the heading.",
        findingsAddressed: [{ findingId: "UI-1", how: "Added the heading." }],
      },
    });
    const h = await harness({
      handlers: {
        ...simpleHandlers([buildStep({ ...passingFiles(1), ...UI_FILES }), fix]),
        uiReviewer: [
          () => reviewerReply([finding("ui", 1, "high", { file: "public/index.html" })]),
          () => reviewerReply(),
        ],
        approver: () =>
          changesRequested([{ findingId: "UI-1", instruction: "Add the page heading." }]),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(requestsOf(h, "securityReviewer")).toHaveLength(1);
    expect(requestsOf(h, "uiReviewer")).toHaveLength(2);
    expect(requestsOf(h, "codeReviewer")).toHaveLength(2);
    const security = (await readJson(h, id, "04-review/round-2/security/review.json")) as {
      status: string;
      carriedFromRound?: number;
    };
    expect(security).toMatchObject({ status: "carried_forward", carriedFromRound: 1 });
    const round2 = (await notices(h, id)).find((n) => n.startsWith("Review round 2:"));
    expect(round2).toContain("carries security forward (nothing in scope changed)");
  });

  it("item 18: a small task takes the light path, one call instead of analysis and plan", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        "supervisor:light": () => ({
          structuredOutput: {
            analysis: analysis([
              point("P1", { source: { kind: "user", quote: "greeting helper" } }),
            ]),
            plan: spec(1),
          },
        }),
      },
      config: lightConfig(),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(requestsOf(h, "supervisor", "light")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(0);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(0);
    expect(requestsOf(h, "supervisor", "light")[0]?.prompt).toContain("<project_map>");
    expect(
      LightRecordSchema.parse(await readJson(h, id, "01-spec/light/light.json")),
    ).toMatchObject({
      status: "applied",
      reasons: [],
      projectMap: true,
    });
    expect(SpecSchema.parse(await readJson(h, id, "01-spec/spec.json")).increments).toHaveLength(1);
    expect(await stateSequence(h, id)).toContain("plan_ready");
  });

  const lightQuestion = () => ({
    structuredOutput: {
      analysis: analysis(
        [
          point("P1", { source: { kind: "user", quote: "greeting helper" } }),
          point("P2", { resolution: "", source: { kind: "question", questionId: "Q1" } }),
        ],
        [question("Q1", ["P2"])],
      ),
      plan: spec(3),
    },
  });
  const lightAnswered = (plan = spec(1)) => ({
    structuredOutput: {
      analysis: analysis([
        point("P1", { source: { kind: "user", quote: "greeting helper" } }),
        point("P2", { source: { kind: "user", quote: "Hello", answerTo: "Q1" } }),
      ]),
      plan,
    },
  });
  const ANSWER_A = {
    kind: "answered" as const,
    answers: [{ id: "Q1", selection: ["a"], answered_by: "operator" as const }],
    unanswered: [],
  };

  it("a light answer with a question asks it from the light analysis, and the answers go back to a light call", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        "supervisor:light": [lightQuestion, () => lightAnswered()],
      },
      channel: new ScriptedChannel([ANSWER_A]),
      config: lightConfig(),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    // No full analysis and no full plan: the light work was kept.
    expect(requestsOf(h, "supervisor", "light")).toHaveLength(2);
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(0);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(0);
    expect(h.channel.questionnaires).toHaveLength(1);
    expect(h.channel.questionnaires[0]?.questions.map((q) => q.id)).toEqual(["Q1"]);
    const second = requestsOf(h, "supervisor", "light")[1];
    expect(second?.prompt).toContain("<earlier_rounds>");
    expect(second?.prompt).toContain("New questions start at Q2");
    const light = LightRecordSchema.parse(await readJson(h, id, "01-spec/light/light.json"));
    expect(light).toMatchObject({ status: "applied", round: 2 });
    expect(await stateSequence(h, id)).toContain("awaiting_answers");
    const reused = (await notices(h, id)).filter((n) => n.startsWith("Light analysis reused"));
    expect(reused).toEqual([
      "Light analysis reused: 1 question for the requester asked from it; the full analysis does not run",
      "Light analysis reused: the answers went back to one light call, which made the plan",
    ]);
    // Both light calls are counted.
    const metas = (await h.runLog.list(ref(h, id), "01-spec/")).filter((p) =>
      p.endsWith("meta.json"),
    );
    expect(metas.sort()).toEqual(["01-spec/light/meta.json", "01-spec/meta.json"]);
  });

  it("a light plan over the limits after the answers keeps the light analysis and runs only the full plan step", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        "supervisor:light": [lightQuestion, () => lightAnswered(spec(4))],
      },
      channel: new ScriptedChannel([ANSWER_A]),
      config: lightConfig(),
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(requestsOf(h, "supervisor", "light")).toHaveLength(2);
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(0);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(1);
    const light = LightRecordSchema.parse(await readJson(h, id, "01-spec/light/light.json"));
    expect(light).toMatchObject({
      status: "fallback",
      round: 2,
      reasons: ["4 increments (at most 3)"],
    });
    expect(await notices(h, id)).toContain(
      "Light analysis reused after the answers; the full plan step runs from it: 4 increments (at most 3)",
    );
    // The full plan (one increment) is the one built.
    expect(requestsOf(h, "builder")).toHaveLength(1);
  });

  it("a failed light call after the answers runs the full analysis with the light round as context", async () => {
    const invalid = () => ({ structuredOutput: { nope: true } });
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        "supervisor:light": [lightQuestion, invalid, invalid],
      },
      channel: new ScriptedChannel([ANSWER_A]),
      config: lightConfig(),
    });
    const { record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "analyze")[0]?.prompt).toContain("<earlier_rounds>");
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(1);
  });

  it("item 18: a feature that is not small takes the full path without a light call", async () => {
    const long = `Add a greeting helper. ${"More detail about the greeting. ".repeat(30)}`;
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        normalizer: () => ({
          structuredOutput: {
            title: "Add a greeting helper",
            kind: "feature",
            description: long,
            language: "en",
          },
        }),
      },
      config: lightConfig(),
    });
    const { id, record } = await startTask(h, long);
    expect(record.state).toBe("human_review");
    expect(requestsOf(h, "supervisor", "light")).toHaveLength(0);
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(1);
    expect(await readJson(h, id, "01-spec/light/light.json")).toBeUndefined();
  });
});

describe("preview feedback with the bounded adjust (item 20)", { timeout: 300_000 }, () => {
  const PER_MILESTONE: PreviewConfig = { mode: "per_milestone" };
  const COMMENT = "Orders need a delivery date";
  type Holder = { h?: Harness };
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });

  function builderWithFeedback(holder: Holder, n: number): FakeHandler {
    return async (req, callIndex) => {
      const h = holder.h as Harness;
      await h.orchestrator.addPreviewFeedback(h.env.tenantId, req.taskId, {
        previewId: "P1",
        text: COMMENT,
        by: "operator",
      });
      return buildStep(passingFiles(n))(req, callIndex);
    };
  }

  function handlers(holder: Holder, extra: FakeHandlers): FakeHandlers {
    return {
      ...simpleHandlers([
        buildStep(passingFiles(1)),
        builderWithFeedback(holder, 2),
        buildStep(passingFiles(3)),
      ]),
      "supervisor:plan": () => ({ structuredOutput: spec(3) }),
      ...extra,
    };
  }

  async function runWith(extra: FakeHandlers) {
    const holder: Holder = {};
    const h = await makeHarness({ handlers: handlers(holder, extra) });
    harnesses.push(h);
    holder.h = h;
    const { task } = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
      previews: PER_MILESTONE,
    });
    const record = await h.orchestrator.run(h.env.tenantId, task.id);
    return { h, id: task.id, record };
  }

  it("adjusts the plan without a full replan when the feedback fits", async () => {
    const { h, id, record } = await runWith({
      "supervisor:adjust": () => ({
        structuredOutput: {
          needsFullReplan: false,
          reason: "Increment 3 also shows the delivery date.",
          newIncrements: [],
          newCriteria: [],
          editedIncrements: [
            {
              id: "I3",
              title: "Increment 3",
              description: "Build part 3 and show the delivery date",
              criteria: ["AC3"],
            },
          ],
          affectedFiles: ["src/greet.mjs"],
          captures: [],
        },
      }),
    });
    expect(record.state).toBe("human_review");
    expect(requestsOf(h, "supervisor", "adjust")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "adjust")[0]?.prompt).toContain(COMMENT);
    // No second analysis and no second plan.
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(1);
    expect(requestsOf(h, "builder")).toHaveLength(3);

    const events = await h.store.events(h.env.tenantId, id);
    expect(events.find((e) => e.from === "previewing" && e.to === "analyzing")?.note).toBe(
      "Feedback P1/F1 on a preview: plan adjusted (v2)",
    );
    const state = RunStateSchema.parse(await readJson(h, id, "run.json"));
    expect(state.planVersion).toBe(2);
    expect(state.consumedFeedback).toEqual(["P1/F1"]);
    const adjusted = SpecSchema.parse(await readJson(h, id, "01-spec/spec.json"));
    expect(adjusted.increments[2]?.description).toBe("Build part 3 and show the delivery date");
    expect(adjusted.increments.slice(0, 2)).toEqual(
      SpecSchema.parse(await readJson(h, id, "01-spec/spec.v1.json")).increments.slice(0, 2),
    );
    expect(
      PlanAdjustRecordSchema.parse(await readJson(h, id, "01-spec/adjust/v1/adjust.json")),
    ).toMatchObject({ status: "applied", refs: ["P1/F1"], builtCount: 2 });
  });

  it("runs the full analysis and plan when the adjust says the feedback needs it", async () => {
    const { h, id, record } = await runWith({
      "supervisor:adjust": () => ({
        structuredOutput: {
          needsFullReplan: true,
          reason: "Delivery dates change the order model.",
          newIncrements: [],
          newCriteria: [],
          editedIncrements: [],
          affectedFiles: [],
          captures: [],
        },
      }),
    });
    expect(record.state).toBe("human_review");
    expect(requestsOf(h, "supervisor", "adjust")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(2);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(2);
    expect(
      PlanAdjustRecordSchema.parse(await readJson(h, id, "01-spec/adjust/v1/adjust.json")),
    ).toMatchObject({ status: "full_replan", reason: "Delivery dates change the order model." });
    expect(await notices(h, id)).toContain(
      "Feedback P1/F1: the full plan step runs (Delivery dates change the order model.)",
    );
  });
});
