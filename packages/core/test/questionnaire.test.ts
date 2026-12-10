import { describe, expect, it } from "vitest";
import {
  AnswerSchema,
  AnswersSchema,
  ClientQuestionnaireSchema,
  ClientQuestionSchema,
  InternalQuestionnaireSchema,
  InternalQuestionSchema,
  noWorkAnswer,
  validateAnswers,
} from "../src/questionnaire.js";

const clientQuestion = {
  id: "Q1",
  topic: "roles",
  question: "Which orders does a driver see?",
  why_it_matters: "It decides what data each driver can access.",
  type: "single" as const,
  options: [
    { id: "a", text: "Only assigned orders" },
    { id: "b", text: "All orders of the day" },
  ],
  suggestion: ["a"],
  free_text: { label: "Other", hint: "Describe it" },
  if_unanswered: "We will show only assigned orders.",
};

const internalQuestion = {
  ...clientQuestion,
  internal_reason: "The task does not say which orders.",
  point_ids: ["P2"],
  impact: "medium" as const,
};

const multiple = {
  ...internalQuestion,
  id: "Q2",
  type: "multiple" as const,
  options: [
    { id: "a", text: "Email" },
    { id: "b", text: "SMS" },
    { id: "c", text: "Push" },
  ],
  suggestion: ["a", "c"],
};

describe("ClientQuestion and InternalQuestion", () => {
  it("accept a valid question", () => {
    expect(ClientQuestionSchema.safeParse(clientQuestion).success).toBe(true);
    expect(InternalQuestionSchema.safeParse(internalQuestion).success).toBe(true);
    expect(InternalQuestionSchema.safeParse(multiple).success).toBe(true);
  });

  it("reject a question with no options", () => {
    expect(ClientQuestionSchema.safeParse({ ...clientQuestion, options: [] }).success).toBe(false);
  });

  it("reject a question without free_text", () => {
    const { free_text: _freeText, ...withoutFreeText } = clientQuestion;
    expect(ClientQuestionSchema.safeParse(withoutFreeText).success).toBe(false);
    expect(
      ClientQuestionSchema.safeParse({ ...clientQuestion, free_text: { label: "" } }).success,
    ).toBe(false);
  });

  it("reject a single choice question with two suggestions", () => {
    expect(
      ClientQuestionSchema.safeParse({ ...clientQuestion, suggestion: ["a", "b"] }).success,
    ).toBe(false);
  });

  it("reject a suggestion that is not an option", () => {
    expect(ClientQuestionSchema.safeParse({ ...clientQuestion, suggestion: ["z"] }).success).toBe(
      false,
    );
    expect(InternalQuestionSchema.safeParse({ ...multiple, suggestion: ["a", "d"] }).success).toBe(
      false,
    );
  });

  it("reject duplicate option ids and bad option ids", () => {
    const duplicate = [
      { id: "a", text: "x" },
      { id: "a", text: "y" },
    ];
    expect(ClientQuestionSchema.safeParse({ ...clientQuestion, options: duplicate }).success).toBe(
      false,
    );
    expect(
      ClientQuestionSchema.safeParse({ ...clientQuestion, options: [{ id: "A", text: "x" }] })
        .success,
    ).toBe(false);
  });

  it("reject an empty suggestion list", () => {
    expect(InternalQuestionSchema.safeParse({ ...multiple, suggestion: [] }).success).toBe(false);
  });

  it("client question rejects internal_reason and other internal keys", () => {
    expect(
      ClientQuestionSchema.safeParse({ ...clientQuestion, internal_reason: "x" }).success,
    ).toBe(false);
    expect(ClientQuestionSchema.safeParse(internalQuestion).success).toBe(false);
  });

  it("internal question requires its internal fields", () => {
    expect(InternalQuestionSchema.safeParse(clientQuestion).success).toBe(false);
    expect(InternalQuestionSchema.safeParse({ ...internalQuestion, point_ids: [] }).success).toBe(
      false,
    );
  });
});

describe("questionnaires", () => {
  it("accept valid internal and client questionnaires", () => {
    expect(
      InternalQuestionnaireSchema.safeParse({
        schemaVersion: 1,
        audience: "internal",
        taskId: "T-0001",
        round: 1,
        language: "es",
        questions: [internalQuestion],
        proposeClosing: false,
      }).success,
    ).toBe(true);
    const client = {
      schemaVersion: 1,
      audience: "client",
      taskId: "T-0001",
      round: 1,
      language: "en",
      questions: [clientQuestion],
    };
    expect(ClientQuestionnaireSchema.safeParse(client).success).toBe(true);
    expect(
      ClientQuestionnaireSchema.safeParse({ ...client, questions: [internalQuestion] }).success,
    ).toBe(false);
    expect(ClientQuestionnaireSchema.safeParse({ ...client, proposeClosing: true }).success).toBe(
      false,
    );
  });
});

describe("Answer", () => {
  const base = { id: "Q1", answered_by: "operator" as const };

  it("is valid with a selection only", () => {
    expect(AnswerSchema.safeParse({ ...base, selection: ["a"] }).success).toBe(true);
  });

  it("is valid with free text only", () => {
    expect(AnswerSchema.safeParse({ ...base, selection: [], free_text: "Today" }).success).toBe(
      true,
    );
  });

  it("is valid with both", () => {
    expect(
      AnswerSchema.safeParse({
        ...base,
        selection: ["b"],
        free_text: "and yesterday",
        answered_by: "user",
        on_behalf_of: "client",
      }).success,
    ).toBe(true);
  });

  it("rejects an empty answer", () => {
    expect(AnswerSchema.safeParse({ ...base, selection: [] }).success).toBe(false);
    expect(AnswerSchema.safeParse({ ...base, selection: [], free_text: "   " }).success).toBe(
      false,
    );
  });

  it("rejects unknown fields and values", () => {
    expect(AnswerSchema.safeParse({ ...base, selection: ["a"], extra: 1 }).success).toBe(false);
    expect(AnswerSchema.safeParse({ ...base, selection: ["a"], answered_by: "x" }).success).toBe(
      false,
    );
    expect(AnswerSchema.safeParse({ ...base, id: "P1", selection: ["a"] }).success).toBe(false);
  });

  it("validates the answers file", () => {
    const answers = {
      schemaVersion: 1,
      audience: "internal",
      taskId: "T-0001",
      round: 1,
      answers: [{ ...base, selection: ["a"] }],
      unanswered: ["Q2"],
      submittedAt: "2026-12-06T00:00:00.000Z",
    };
    expect(AnswersSchema.parse(JSON.parse(JSON.stringify(answers)))).toEqual(answers);
    expect(AnswersSchema.safeParse({ ...answers, submittedAt: "now" }).success).toBe(false);
  });
});

describe("validateAnswers", () => {
  const questions = [internalQuestion, multiple];
  const answer = (id: string, selection: string[], free_text?: string) => ({
    id,
    selection,
    answered_by: "operator" as const,
    ...(free_text === undefined ? {} : { free_text }),
  });

  it("accepts answers and unanswered ids that partition the questions", () => {
    expect(validateAnswers(questions, [answer("Q1", ["a"]), answer("Q2", ["a", "b"])], [])).toEqual(
      [],
    );
    expect(validateAnswers(questions, [answer("Q2", [], "Only email")], ["Q1"])).toEqual([]);
    expect(validateAnswers(questions, [], ["Q1", "Q2"])).toEqual([]);
  });

  it("reports an unknown question", () => {
    expect(validateAnswers(questions, [answer("Q9", ["a"])], ["Q1", "Q2"])).toContain(
      "Q9: unknown question",
    );
    expect(validateAnswers(questions, [], ["Q1", "Q2", "Q9"])).toContain("Q9: unknown question");
  });

  it("reports an unknown option", () => {
    expect(validateAnswers(questions, [answer("Q1", ["z"])], ["Q2"])).toContain(
      "Q1: unknown option z",
    );
  });

  it("reports more than one selection on a single choice question", () => {
    expect(validateAnswers(questions, [answer("Q1", ["a", "b"])], ["Q2"])).toContain(
      "Q1: single choice takes one option",
    );
  });

  it("reports a question answered twice", () => {
    expect(
      validateAnswers(questions, [answer("Q1", ["a"]), answer("Q1", ["b"])], ["Q2"]),
    ).toContain("Q1: answered twice");
  });

  it("reports a question both answered and unanswered", () => {
    expect(validateAnswers(questions, [answer("Q1", ["a"])], ["Q1", "Q2"])).toContain(
      "Q1: both answered and unanswered",
    );
  });

  it("reports a question that is neither answered nor unanswered", () => {
    expect(validateAnswers(questions, [answer("Q1", ["a"])], [])).toEqual([
      "Q2: neither answered nor left unanswered",
    ]);
  });
});

describe("options that mean nothing is to be built (repeat trial of milestone 8)", () => {
  const nothing = {
    ...multiple,
    question: "What else should the list do?",
    options: [...multiple.options, { id: "d", text: "Nothing more" }],
    no_work_options: ["d"],
  };
  const pick = (selection: string[], extra: Record<string, string> = {}) => ({
    id: "Q2",
    selection,
    ...extra,
  });

  it("must name option ids, and the client question never carries them", () => {
    expect(InternalQuestionSchema.safeParse(nothing).success).toBe(true);
    expect(InternalQuestionSchema.safeParse({ ...nothing, no_work_options: ["z"] }).success).toBe(
      false,
    );
    expect(
      ClientQuestionSchema.safeParse({ ...clientQuestion, no_work_options: ["a"] }).success,
    ).toBe(false);
  });

  it("finds an answer that chose only such options, with nothing written", () => {
    expect(noWorkAnswer([nothing], [pick(["d"])])).toEqual({
      questionId: "Q2",
      question: "What else should the list do?",
      options: ["Nothing more"],
    });
    expect(noWorkAnswer([nothing], [pick(["a", "d"])])).toBeUndefined();
    expect(noWorkAnswer([nothing], [pick(["d"], { free_text: "but add SMS" })])).toBeUndefined();
    expect(noWorkAnswer([nothing], [pick(["d"], { instruction: "Add SMS." })])).toBeUndefined();
    expect(noWorkAnswer([multiple], [pick(["a"])])).toBeUndefined();
    expect(noWorkAnswer([nothing], [])).toBeUndefined();
  });
});
