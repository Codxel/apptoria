import {
  type BrainDecision,
  type BrainEntry,
  type BrainLesson,
  type BrainSnapshot,
  rankDecisions,
  selectGuidance,
} from "@apptoria/core";
import { describe, expect, it } from "vitest";
import {
  analyzeCall,
  GUIDANCE_HEADER,
  renderBrainContext,
  settledWarnings,
  validateAnalysis,
} from "../src/index.js";
import { allowAll, analysis, analysisWithQuestion, brain, question, task } from "./fixtures.js";

/** Milestone 5 tests A3 and A4: the capped brain block and the questionnaire that does not ask again. */

function decision(n: number, overrides: Partial<BrainDecision> = {}): BrainDecision {
  const id = String(n).padStart(4, "0");
  return {
    layer: "project",
    path: `brain/decisions/${id}-rule-${n}.md`,
    id,
    title: `Rule ${n}`,
    status: "accepted",
    tags: [],
    decision: `Rule number ${n} holds.`,
    ...overrides,
  };
}

function lesson(n: number, overrides: Partial<BrainLesson> = {}): BrainLesson {
  return {
    layer: "project",
    path: `brain/lessons/2026-12-0${n}-T-000${n}-lesson-${n}.md`,
    title: `Lesson ${n}`,
    status: "active",
    date: `2026-12-0${n}`,
    appliesTo: ["builder"],
    tags: [],
    guidance: `Run the tests with npm test number ${n}. Never call npx.`,
    ...overrides,
  };
}

const HEADERS = {
  tools: "Search the brain with brain_search and open an entry with brain_read",
  files: "Open an entry with Read before you rely on it.",
  none: "You cannot open entries.",
};

describe("renderBrainContext with the brain view (A3)", () => {
  const all = [
    ...Array.from({ length: 41 }, (_, i) => decision(i + 1)),
    decision(42, { status: "superseded by 0043", title: "Old rule" }),
  ];
  const ranked = rankDecisions(all, { text: "rule", limit: 40 });
  const lessons = [lesson(1), lesson(2, { appliesTo: ["reviewers"] })];
  const view: BrainSnapshot = {
    ...brain,
    decisions: ranked.decisions,
    lessons,
    omitted: { decisions: ranked.omitted, others: 0 },
    guidance: selectGuidance(lessons, {
      machine: "builder",
      text: "tests",
      limit: 6,
      maxChars: 1500,
    }),
  };

  it("prints 40 decision lines and the count line, and no superseded decision", () => {
    const text = renderBrainContext(view, { tools: true });
    const lines = text.split("\n").filter((l) => l.startsWith("project | brain/decisions/"));
    expect(lines).toHaveLength(40);
    expect(text).toContain("1 more decision: find it with brain_search");
    expect(text).not.toContain("Old rule");
  });

  it("prints no line per lesson, only their count, and the guidance block", () => {
    const text = renderBrainContext(view, { tools: true });
    expect(text).not.toContain("brain/lessons/2026-12-02");
    expect(text).toContain("2 lessons: find them with brain_search (tag or words)");
    expect(text).toContain(GUIDANCE_HEADER);
    expect(text).toContain(
      "- project | brain/lessons/2026-12-01-T-0001-lesson-1.md | Run the tests with npm test number 1.",
    );
    expect(text.indexOf(GUIDANCE_HEADER)).toBeLessThan(text.indexOf("</brain>"));
  });

  it("leaves the guidance block out when there is none, and keeps the three headers", () => {
    const plain = renderBrainContext({ ...view, guidance: [] }, { tools: true });
    expect(plain).not.toContain("### Guidance");
    expect(renderBrainContext(view, { tools: true })).toContain(HEADERS.tools);
    expect(renderBrainContext(view)).toContain(HEADERS.files);
    const none = renderBrainContext(view, { tools: "none" });
    expect(none).toContain(HEADERS.none);
    expect(none).not.toContain("### Guidance");
    expect(none).not.toContain("brain_search");
    expect(none).toContain("1 more decision is not listed.");
  });

  it("renders a snapshot without the view as before", () => {
    const before = renderBrainContext(brain, { tools: true });
    expect(before).not.toContain("more decision");
    expect(before).not.toContain("lesson");
    expect(before.endsWith("project | brain/product.md\n</brain>")).toBe(true);
  });
});

describe("the questionnaire does not ask again (A4)", () => {
  it("the analyze prompt tells the Supervisor to search the brain before asking", () => {
    const call = analyzeCall({
      task,
      round: 1,
      history: [],
      brain,
      cwd: "/ws",
      factoryBrainDir: "/factory/brain",
      guard: allowAll,
      tools: ["Read"],
      validate: async () => [],
    });
    const system = (call.systemPrompt as { kind: "custom"; text: string }).text;
    expect(system).toContain(
      "Before you write a question, search the brain for its subject. When an accepted decision of the product answers it, resolve the point with a brain source and do not ask.",
    );
  });

  const settled: BrainEntry = {
    layer: "project",
    path: "brain/decisions/0002-driver-order-visibility.md",
    title: "0002. Drivers see only their own orders",
    status: "accepted",
    tags: ["orders", "drivers"],
    text: "# 0002. Drivers see only their own orders\n\n- Status: accepted\n\n## Decision\nEach driver sees only their own orders; never the orders of other drivers.\n",
  };

  it("warns, and never errors, for a question an accepted project decision answers", async () => {
    const result = await validateAnalysis(analysisWithQuestion(), {
      round: 1,
      history: [],
      brainExists: async () => true,
      taskDescription: task.description,
      settledDecisions: [settled],
    });
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([
      "Q1 may already be settled by brain/decisions/0002-driver-order-visibility.md",
    ]);
  });

  it("does not warn for a factory decision, a superseded one, or an unrelated one", () => {
    const out = analysisWithQuestion();
    expect(settledWarnings(out, [{ ...settled, layer: "factory" }])).toEqual([]);
    expect(settledWarnings(out, [{ ...settled, status: "superseded by 0003" }])).toEqual([]);
    expect(
      settledWarnings(out, [
        {
          ...settled,
          title: "0005. Invoices are monthly",
          tags: ["billing"],
          text: "# 0005. Invoices are monthly\n\n## Decision\nInvoices go out monthly.\n",
        },
      ]),
    ).toEqual([]);
    expect(settledWarnings(analysis({ questions: [] }), [settled])).toEqual([]);
    expect(settledWarnings(analysis({ questions: [question({ id: "Q3" })] }), [settled])).toEqual([
      "Q3 may already be settled by brain/decisions/0002-driver-order-visibility.md",
    ]);
  });
});
