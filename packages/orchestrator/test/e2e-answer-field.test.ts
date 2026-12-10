import {
  type Answer,
  AnswersSchema,
  type InternalQuestion,
  readAnswerField,
  type SupervisorAnalyzeOutput,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  analysis,
  type Harness,
  makeHarness,
  normalized,
  point,
  question,
  readJson,
  spec,
} from "./helpers.js";

/** Milestone 8 item 29: one `answer` field per question. */

const Q1: InternalQuestion = question("Q1", ["P2"], {
  question: "Which orders can each driver see?",
  options: [
    { id: "a", text: "Only their own" },
    { id: "b", text: "All orders in their zone" },
    { id: "c", text: "All orders" },
  ],
  suggestion: ["a"],
  if_unanswered: "We will assume only their own orders.",
});

function round1(): SupervisorAnalyzeOutput {
  return analysis(
    [
      point("P1", { source: { kind: "user", quote: "driver accounts" } }),
      point("P2", {
        statement: "Which orders a driver sees.",
        resolution: "",
        source: { kind: "question", questionId: "Q1" },
        impact: "medium",
      }),
    ],
    [Q1],
  );
}

function round2(): SupervisorAnalyzeOutput {
  return analysis([
    point("P1", { source: { kind: "user", quote: "driver accounts" } }),
    point("P2", { statement: "Orders a driver sees.", resolution: "As the answer says." }),
  ]);
}

/** An answer in the one field format, read the way `answer --answers` reads it. */
function oneField(raw: string): Answer {
  const field = readAnswerField(raw, Q1);
  return field.kind === "text"
    ? {
        id: "Q1",
        selection: [],
        free_text: field.text,
        answer: field.text,
        answered_by: "operator",
      }
    : { id: "Q1", selection: field.selection, answer: raw.trim(), answered_by: "operator" };
}

describe("one answer field per question (milestone 8 item 29)", { timeout: 120_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  async function answered(answer: Answer, extra: Record<string, unknown> = {}) {
    h = await makeHarness({
      handlers: {
        normalizer: () => normalized("Add driver accounts"),
        "supervisor:analyze": [
          () => ({ structuredOutput: round1() }),
          () => ({ structuredOutput: round2() }),
        ],
        "supervisor:plan": () => ({ structuredOutput: spec(1) }),
        builder: () => ({
          outcome: "error",
          errors: ["not scripted"],
          cause: "unknown",
          costUsd: 0,
        }),
        ...extra,
      },
    });
    const created = await h.orchestrator.createTask({
      text: "Add driver accounts so each driver sees their orders",
      project: h.project,
    });
    const id = created.task.id;
    const first = await h.orchestrator.run(h.env.tenantId, id);
    expect(first.state).toBe("awaiting_answers");
    await h.orchestrator.submitAnswers(h.env.tenantId, id, [answer], []);
    // The build is not scripted here: the run goes past the plan, which is what these tests read.
    await h.orchestrator.run(h.env.tenantId, id);
    const saved = AnswersSchema.parse(await readJson(h, id, "00-analysis/round-1/answers.json"));
    const interpretCalls = h.runner.requests.filter((r) => r.mode === "answer");
    const plan = h.runner.requests.find((r) => r.mode === "plan");
    expect(plan).toBeDefined();
    return { saved, interpretCalls, planPrompt: plan?.prompt ?? "" };
  }

  it("a letter is that option, with no model call", async () => {
    const { saved, interpretCalls, planPrompt } = await answered(oneField(" B) "));
    expect(saved.answers[0]).toMatchObject({ id: "Q1", selection: ["b"], answer: "B)" });
    expect(saved.interpretation).toBeUndefined();
    expect(interpretCalls).toHaveLength(0);
    expect(planPrompt).toContain('"selection": [\n');
  });

  it("an empty answer takes the recommended option, with no model call", async () => {
    const { saved, interpretCalls } = await answered(oneField(""));
    expect(saved.answers[0]).toMatchObject({ selection: ["a"], answer: "" });
    expect(interpretCalls).toHaveLength(0);
  });

  it("free text is kept verbatim and read by one small call; the words bind", async () => {
    const text = "Their zone, but never orders marked private";
    const { saved, interpretCalls, planPrompt } = await answered(oneField(text), {
      answer: () => ({
        structuredOutput: {
          answers: [{ id: "Q1", option_ids: ["b"], instruction: text }],
        },
      }),
    });
    expect(interpretCalls).toHaveLength(1);
    const call = interpretCalls[0];
    // The cheapest text-only machine of the test config, with no tools.
    expect(call?.machine).toBe("normalizer");
    expect(call?.tools).toEqual([]);
    expect(call?.prompt).toContain(text);
    expect(saved.interpretation).toBe("done");
    expect(saved.answers[0]).toEqual({
      id: "Q1",
      selection: ["b"],
      free_text: text,
      answer: text,
      instruction: text,
      answered_by: "operator",
    });
    // The plan step sees the option and the binding words.
    expect(planPrompt).toContain(`"instruction": "${text}"`);
    expect(planPrompt).toContain("they bind, and win over the text of a selected option");
    const meta = await readJson(
      h as Harness,
      saved.taskId,
      "00-analysis/round-1/answers/meta.json",
    );
    expect(meta).toMatchObject({ step: "interpret_answers", mode: "answer" });
  });

  it("a failed interpretation keeps the text as written and does not block", async () => {
    const text = "Something else entirely";
    const { saved } = await answered(oneField(text), {
      answer: () => ({
        structuredOutput: { answers: [{ id: "Q1", option_ids: [], instruction: "not copied" }] },
      }),
    });
    expect(saved.interpretation).toBe("failed");
    expect(saved.answers[0]).toMatchObject({ selection: [], free_text: text });
    expect(saved.answers[0]?.instruction).toBeUndefined();
  });

  it("an old two-field answer (selection plus details) still works, with no model call", async () => {
    const { saved, interpretCalls, planPrompt } = await answered({
      id: "Q1",
      selection: ["c"],
      free_text: "but hide cancelled orders",
      answered_by: "operator",
    });
    expect(saved.answers[0]).toMatchObject({
      selection: ["c"],
      free_text: "but hide cancelled orders",
    });
    expect(saved.interpretation).toBeUndefined();
    expect(interpretCalls).toHaveLength(0);
    expect(planPrompt).toContain("but hide cancelled orders");
  });
});
