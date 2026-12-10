import { describe, expect, it } from "vitest";
import {
  AnalysisPointSchema,
  BRAIN_PATH_PATTERN,
  BrainContradictionSchema,
  PointSourceSchema,
} from "../src/analysis.js";
import {
  AnalysisSchema,
  SupervisorAnalyzeOutputSchema,
  SupervisorAnalyzeWireSchema,
} from "../src/analysis-output.js";

const point = {
  id: "P1",
  topic: "roles",
  statement: "Drivers see only their own orders.",
  resolution: "Each driver sees the orders assigned to them.",
  source: { kind: "user", quote: "each driver sees their orders" },
  impact: "high",
  areas: ["auth", "data_model"],
  areaEffect: "touches",
} as const;

const question = {
  id: "Q1",
  topic: "roles",
  question: "Which orders does a driver see?",
  why_it_matters: "It decides what data each driver can access.",
  type: "single",
  options: [
    { id: "a", text: "Only assigned orders" },
    { id: "b", text: "All orders of the day" },
  ],
  suggestion: ["a"],
  free_text: { label: "Other" },
  if_unanswered: "We will show only assigned orders.",
  internal_reason: "The task does not say.",
  point_ids: ["P2"],
  impact: "medium",
} as const;

const analyzeOutput = {
  summary: "Driver accounts with their own orders.",
  points: [
    point,
    {
      id: "P2",
      topic: "roles",
      statement: "Which orders a driver sees.",
      resolution: "",
      source: { kind: "question", questionId: "Q1" },
      impact: "medium",
      areas: ["auth"],
      areaEffect: "touches",
    },
  ],
  questions: [question],
  proposeClosing: false,
};

describe("PointSource", () => {
  it.each([
    { kind: "user", quote: "x" },
    { kind: "user", quote: "x", answerTo: "Q3" },
    { kind: "brain", layer: "factory", path: "brain/decisions/0004-client-app-stack.md" },
    { kind: "brain", layer: "project", path: "brain/glossary.md", excerpt: "Driver: ..." },
    { kind: "standard", name: "secure login" },
    { kind: "assumption", questionId: "Q1" },
    { kind: "question", questionId: "Q12" },
  ])("accepts %j", (source) => {
    expect(PointSourceSchema.safeParse(source).success).toBe(true);
  });

  it.each([
    { kind: "user" },
    { kind: "user", quote: "" },
    { kind: "user", quote: "x", answerTo: "P1" },
    { kind: "user", quote: "x", path: "brain/a.md" },
    { kind: "brain", layer: "factory" },
    { kind: "brain", layer: "global", path: "brain/a.md" },
    { kind: "brain", layer: "factory", path: "brain/a.md", quote: "x" },
    { kind: "standard", name: "" },
    { kind: "standard", name: "x", questionId: "Q1" },
    { kind: "assumption", questionId: "1" },
    { kind: "assumption", questionId: "Q1", quote: "x" },
    { kind: "question", name: "x" },
    { kind: "guess", note: "x" },
    {},
  ])("rejects %j", (source) => {
    expect(PointSourceSchema.safeParse(source).success).toBe(false);
  });
});

describe("BRAIN_PATH_PATTERN", () => {
  it.each(["brain/conventions.md", "brain/decisions/0007-sourced-points.md", "brain/a_b/c-d.e.md"])(
    "accepts %s",
    (p) => {
      expect(BRAIN_PATH_PATTERN.test(p)).toBe(true);
    },
  );

  it.each([
    "brain/",
    "brain/x.txt",
    "docs/brain/x.md",
    "/brain/x.md",
    "brain\\decisions\\0001.md",
    "brain/has space.md",
    "Brain/x.md",
  ])("rejects %s", (p) => {
    expect(BRAIN_PATH_PATTERN.test(p)).toBe(false);
  });
});

describe("AnalysisPoint", () => {
  it("accepts a sourced point", () => {
    expect(AnalysisPointSchema.parse(point)).toEqual(point);
  });

  it("reads a point written before milestone 8 as touching its areas (item 8)", () => {
    const { areaEffect: _effect, ...old } = point;
    expect(AnalysisPointSchema.parse(old).areaEffect).toBe("touches");
    expect(AnalysisPointSchema.parse({ ...point, areaEffect: "excludes" }).areaEffect).toBe(
      "excludes",
    );
    expect(AnalysisPointSchema.safeParse({ ...point, areaEffect: "maybe" }).success).toBe(false);
  });

  it("requires areaEffect on the wire (item 8)", () => {
    const { areaEffect: _effect, ...old } = point;
    const wire = { ...analyzeOutput, points: [old] };
    expect(SupervisorAnalyzeWireSchema.safeParse(wire).success).toBe(false);
    expect(SupervisorAnalyzeWireSchema.safeParse({ ...wire, points: [point] }).success).toBe(true);
  });

  it("rejects a point without a source", () => {
    const { source: _source, ...withoutSource } = point;
    expect(AnalysisPointSchema.safeParse(withoutSource).success).toBe(false);
  });

  it("rejects extra keys", () => {
    expect(AnalysisPointSchema.safeParse({ ...point, confidence: 0.9 }).success).toBe(false);
    expect(
      AnalysisPointSchema.safeParse({ ...point, source: { ...point.source, extra: 1 } }).success,
    ).toBe(false);
  });

  it("validates ids, impact and areas", () => {
    expect(AnalysisPointSchema.safeParse({ ...point, id: "Q1" }).success).toBe(false);
    expect(AnalysisPointSchema.safeParse({ ...point, impact: "huge" }).success).toBe(false);
    expect(AnalysisPointSchema.safeParse({ ...point, areas: ["security"] }).success).toBe(false);
    expect(AnalysisPointSchema.safeParse({ ...point, statement: "" }).success).toBe(false);
  });

  it("accepts internal fields and validates the contradiction", () => {
    const contradiction = {
      layer: "project",
      path: "brain/decisions/0002-db.md",
      explanation: "The task asks for another database.",
    };
    expect(
      AnalysisPointSchema.safeParse({
        ...point,
        contradictsBrain: contradiction,
        internalNote: "x",
      }).success,
    ).toBe(true);
    expect(BrainContradictionSchema.safeParse({ ...contradiction, explanation: "" }).success).toBe(
      false,
    );
    expect(
      BrainContradictionSchema.safeParse({ ...contradiction, path: "docs/x.md" }).success,
    ).toBe(false);
  });
});

describe("SupervisorAnalyzeOutput", () => {
  it("accepts a valid output", () => {
    expect(SupervisorAnalyzeOutputSchema.safeParse(analyzeOutput).success).toBe(true);
    expect(SupervisorAnalyzeWireSchema.safeParse(analyzeOutput).success).toBe(true);
  });

  it("requires at least one point", () => {
    expect(SupervisorAnalyzeOutputSchema.safeParse({ ...analyzeOutput, points: [] }).success).toBe(
      false,
    );
  });

  it("rejects extra keys", () => {
    expect(SupervisorAnalyzeOutputSchema.safeParse({ ...analyzeOutput, extra: 1 }).success).toBe(
      false,
    );
  });

  it("applies the question refinements, which the wire schema leaves out", () => {
    const bad = { ...analyzeOutput, questions: [{ ...question, suggestion: ["a", "b"] }] };
    expect(SupervisorAnalyzeOutputSchema.safeParse(bad).success).toBe(false);
    expect(SupervisorAnalyzeWireSchema.safeParse(bad).success).toBe(true);
  });
});

describe("Analysis", () => {
  const analysis = {
    ...analyzeOutput,
    schemaVersion: 1,
    audience: "internal",
    taskId: "T-0001",
    tenantId: "local",
    projectId: "demo",
    round: 1,
    language: "en",
    createdAt: "2026-12-06T00:00:00.000Z",
  };

  it("round trips through JSON", () => {
    expect(AnalysisSchema.parse(JSON.parse(JSON.stringify(analysis)))).toEqual(analysis);
  });

  it("validates the envelope", () => {
    expect(AnalysisSchema.safeParse({ ...analysis, schemaVersion: 2 }).success).toBe(false);
    expect(AnalysisSchema.safeParse({ ...analysis, audience: "client" }).success).toBe(false);
    expect(AnalysisSchema.safeParse({ ...analysis, round: 0 }).success).toBe(false);
    expect(AnalysisSchema.safeParse({ ...analysis, language: "fr" }).success).toBe(false);
    expect(AnalysisSchema.safeParse({ ...analysis, createdAt: "yesterday" }).success).toBe(false);
  });
});
