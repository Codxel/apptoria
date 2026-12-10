import type { BrainLayer, SupervisorPlanOutput } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import { type AnalysisRound, validateAnalysis, validatePlan } from "../src/index.js";
import { analysis, analysisWithQuestion, point, question, spec, task } from "./fixtures.js";

/** Fake brain reader: only these paths exist. */
const existing = new Set(["factory:brain/decisions/0004-client-app-stack.md"]);
const brainExists = async (layer: BrainLayer, path: string) => existing.has(`${layer}:${path}`);

const base = { round: 1, history: [] as AnalysisRound[], brainExists };

function round1(answers: AnalysisRound["answers"], unanswered: string[] = []): AnalysisRound {
  return {
    round: 1,
    output: analysisWithQuestion(),
    ...(answers !== undefined ? { answers } : {}),
    unanswered,
  };
}

describe("validateAnalysis", () => {
  it("accepts a well formed analysis with a linked question", async () => {
    const result = await validateAnalysis(analysisWithQuestion(), {
      ...base,
      taskDescription: task.description,
    });
    expect(result).toEqual({ errors: [], warnings: [] });
  });

  it("rejects duplicate point and question ids", async () => {
    const out = analysisWithQuestion();
    out.points.push(point());
    out.questions.push(question());
    const { errors } = await validateAnalysis(out, base);
    expect(errors).toContain("point id P1 is used more than once");
    expect(errors).toContain("question id Q1 is used more than once");
  });

  it("rejects a dangling question reference", async () => {
    const out = analysis({
      points: [point({ id: "P2", resolution: "", source: { kind: "question", questionId: "Q7" } })],
    });
    const { errors } = await validateAnalysis(out, base);
    expect(errors.join("\n")).toMatch(/P2 references question Q7, which is not in this output/);
  });

  it("rejects question point_ids that do not exist or do not point back", async () => {
    const out = analysisWithQuestion();
    out.questions[0] = question({ point_ids: ["P1", "P9"] });
    const { errors } = await validateAnalysis(out, base);
    const text = errors.join("\n");
    expect(text).toMatch(/Q1 lists point P9, which does not exist/);
    expect(text).toMatch(/Q1 lists point P1, but that point's source is not question Q1/);
    expect(text).toMatch(/P2 references question Q1, but Q1.point_ids omits P2/);
  });

  it("rejects question ids reused from an earlier round", async () => {
    const { errors } = await validateAnalysis(analysisWithQuestion(), {
      ...base,
      round: 2,
      history: [round1(undefined, ["Q1"])],
    });
    expect(errors.join("\n")).toMatch(/question id Q1 was already used in round 1/);
  });

  it("rejects a question that was answered earlier, also under a new id", async () => {
    const answered = round1([{ id: "Q1", selection: ["a"], answered_by: "operator" }]);
    const sameId = await validateAnalysis(analysisWithQuestion(), {
      ...base,
      round: 2,
      history: [answered],
    });
    expect(sameId.errors.join("\n")).toMatch(/Q1 was already asked and answered in round 1/);

    const renamed = analysisWithQuestion();
    renamed.questions[0] = question({ id: "Q2" });
    renamed.points[1] = point({
      id: "P2",
      resolution: "",
      source: { kind: "question", questionId: "Q2" },
    });
    const newId = await validateAnalysis(renamed, { ...base, round: 2, history: [answered] });
    expect(newId.errors.join("\n")).toMatch(/Q2 repeats question Q1, answered in round 1/);
  });

  it("accepts an assumption for a question left unanswered earlier", async () => {
    const out = analysis({
      points: [
        point(),
        point({ id: "P2", source: { kind: "assumption", questionId: "Q1" }, resolution: "Own." }),
      ],
    });
    const { errors } = await validateAnalysis(out, {
      ...base,
      round: 2,
      history: [round1([], ["Q1"])],
    });
    expect(errors).toEqual([]);
  });

  it("rejects an assumption for a question that was answered or never asked", async () => {
    const out = analysis({
      points: [
        point({ id: "P1", source: { kind: "assumption", questionId: "Q1" } }),
        point({ id: "P2", source: { kind: "assumption", questionId: "Q5" } }),
      ],
    });
    const { errors } = await validateAnalysis(out, {
      ...base,
      round: 2,
      history: [round1([{ id: "Q1", selection: ["b"], answered_by: "operator" }])],
    });
    const text = errors.join("\n");
    expect(text).toMatch(/P1 is an assumption for Q1, which was answered/);
    expect(text).toMatch(/P2 is an assumption for Q5, which was not asked in an earlier round/);
  });

  it("rejects an assumption for a question that has no answers yet", async () => {
    const out = analysis({ points: [point({ source: { kind: "assumption", questionId: "Q1" } })] });
    const { errors } = await validateAnalysis(out, {
      ...base,
      round: 2,
      history: [{ round: 1, output: analysisWithQuestion() }],
    });
    expect(errors.join("\n")).toMatch(/was not left unanswered/);
  });

  it("rejects brain paths that do not exist, in sources and in contradictsBrain", async () => {
    const out = analysis({
      points: [
        point({
          source: {
            kind: "brain",
            layer: "factory",
            path: "brain/decisions/0004-client-app-stack.md",
          },
        }),
        point({
          id: "P2",
          source: { kind: "brain", layer: "project", path: "brain/decisions/0099-nope.md" },
          contradictsBrain: {
            layer: "factory",
            path: "brain/missing.md",
            explanation: "The request asks for another stack.",
          },
        }),
      ],
    });
    const { errors } = await validateAnalysis(out, base);
    expect(errors).toHaveLength(2);
    expect(errors.join("\n")).toMatch(/project brain path brain\/decisions\/0099-nope.md/);
    expect(errors.join("\n")).toMatch(
      /P2 contradictsBrain cites factory brain path brain\/missing.md/,
    );
  });

  it("requires proposeClosing from round 3 when there are questions", async () => {
    const history: AnalysisRound[] = [
      { round: 1, output: analysis(), answers: [], unanswered: [] },
      { round: 2, output: analysis(), answers: [], unanswered: [] },
    ];
    const open = await validateAnalysis(analysisWithQuestion(), { ...base, round: 3, history });
    expect(open.errors.join("\n")).toMatch(/round 3 still has questions, so proposeClosing/);

    const closing = await validateAnalysis(
      { ...analysisWithQuestion(), proposeClosing: true },
      { ...base, round: 3, history },
    );
    expect(closing.errors).toEqual([]);

    const round2 = await validateAnalysis(analysisWithQuestion(), { ...base, round: 2, history });
    expect(round2.errors).toEqual([]);
  });

  it("rejects an empty resolution unless the source is a question", async () => {
    const out = analysis({ points: [point({ resolution: "  " })] });
    const { errors } = await validateAnalysis(out, base);
    expect(errors).toEqual([
      "point P1 has an empty resolution; only question points may leave it empty",
    ]);
  });

  it("runs the leak filter over client-facing fields only", async () => {
    const out = analysisWithQuestion();
    out.summary = "Resolved with the brain.";
    out.points[0] = point({
      statement: "Per decision 0004 we use the default stack.",
      internalNote: "brain/decisions/0004-client-app-stack.md says so",
    });
    out.questions[0] = question({
      why_it_matters: "The product supervisor needs it.",
      options: [{ id: "a", text: "Use claude-opus-5-5" }],
      internal_reason: "brain has nothing on this",
    });
    const { errors } = await validateAnalysis(out, {
      ...base,
      leakOptions: { extraTerms: [factoryConfig.machines.builder.model] },
    });
    const text = errors.join("\n");
    expect(text).toMatch(/summary is client-facing .*brain/);
    expect(text).toMatch(/point P1 statement .*decision_id/);
    expect(text).toMatch(/question Q1 why_it_matters .*machine_name/);
    expect(text).toMatch(/question Q1 option a .*model_name/);
    expect(text).not.toMatch(/internalNote|internal_reason/);
  });

  it("warns, without failing, when a user quote is not found", async () => {
    const out = analysis({
      points: [point({ source: { kind: "user", quote: "show a map of all drivers" } })],
    });
    const result = await validateAnalysis(out, { ...base, taskDescription: task.description });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toMatch(/P1 quotes "show a map of all drivers"/);
  });

  it("finds quotes in earlier answers, whitespace and case folded", async () => {
    const out = analysis({
      points: [
        point({ source: { kind: "user", quote: "and SUPERVISORS  see all", answerTo: "Q1" } }),
        point({ id: "P2", source: { kind: "user", quote: "All orders in their zone" } }),
      ],
    });
    const result = await validateAnalysis(out, {
      ...base,
      round: 2,
      taskDescription: task.description,
      history: [
        round1([
          {
            id: "Q1",
            selection: ["b"],
            free_text: "And supervisors see all orders in their zone.",
            answered_by: "operator",
          },
        ]),
      ],
    });
    expect(result).toEqual({ errors: [], warnings: [] });
  });
});

describe("nothing to change (repeat trial of milestone 8)", () => {
  it("accepts a reason without questions and refuses it with questions or empty", async () => {
    const ok = await validateAnalysis(analysis({ nothingToChange: "The filter exists." }), base);
    expect(ok.errors).toEqual([]);
    const empty = await validateAnalysis(analysis({ nothingToChange: " " }), base);
    expect(empty.errors).toContain(
      "nothingToChange is empty; give the reason, or leave it out when there is work",
    );
    const asked = await validateAnalysis(
      { ...analysisWithQuestion(), nothingToChange: "The filter exists." },
      base,
    );
    expect(asked.errors).toContain(
      "nothingToChange is set while questions are asked; ask the questions and leave nothingToChange out",
    );
  });
});

describe("validatePlan", () => {
  const plan = (): SupervisorPlanOutput => {
    const { schemaVersion: _v, taskId: _t, ...rest } = structuredClone(spec);
    return rest;
  };

  it("accepts a valid plan", async () => {
    expect(await validatePlan(plan(), { brainExists })).toEqual([]);
  });

  it("rejects an uncovered criterion", async () => {
    const out = plan();
    out.increments = [out.increments[0] as SupervisorPlanOutput["increments"][number]];
    expect(await validatePlan(out, { brainExists })).toContain(
      "AC2 is not covered by any increment",
    );
  });

  it("rejects an unknown criterion id", async () => {
    const out = plan();
    out.increments[1] = { id: "I2", title: "Visibility", criteria: ["AC2", "AC9"], usable: true };
    expect(await validatePlan(out, { brainExists })).toContain("I2 lists unknown criterion AC9");
  });

  it("checks contradictsBrain paths and leaks in client-facing fields", async () => {
    const out = plan();
    out.contradictsBrain = [{ layer: "project", path: "brain/nope.md", explanation: "x" }];
    out.stack = { name: "Next.js", reason: "Chosen by brain/decisions/0004-client-app-stack.md" };
    out.increments[0] = { ...spec.increments[0], description: "Ask the orchestrator" } as never;
    const errors = await validatePlan(out, { brainExists });
    const text = errors.join("\n");
    expect(text).toMatch(/contradictsBrain\[0\] cites project brain path brain\/nope.md/);
    expect(text).toMatch(/stack.reason is client-facing/);
    expect(text).toMatch(/increment I1 description .*machine_name/);
  });
});
