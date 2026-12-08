import { describe, expect, it } from "vitest";
import {
  firstSentence,
  isInactiveStatus,
  lessonAudienceOf,
  rankDecisions,
  renderGuidanceLine,
  scoreEntry,
  searchEntries,
  selectGuidance,
  wordOverlap,
} from "../src/brain-search.js";
import type { BrainDecision, BrainLesson } from "../src/ports.js";

const lesson = (over: Partial<BrainLesson> & Pick<BrainLesson, "path">): BrainLesson => ({
  layer: "project",
  title: "A lesson",
  status: "active",
  date: "2026-12-01",
  appliesTo: ["builder"],
  tags: [],
  guidance: "Do the thing. Then more.",
  ...over,
});

const dec = (over: Partial<BrainDecision> & Pick<BrainDecision, "id">): BrainDecision => ({
  layer: "project",
  path: `brain/decisions/${over.id}-x.md`,
  title: "Decision",
  status: "accepted",
  tags: [],
  decision: "Something.",
  ...over,
});

describe("selectGuidance (K9)", () => {
  it("filters by machine group, keeps only active lessons", () => {
    const lessons = [
      lesson({ path: "brain/lessons/a.md", appliesTo: ["builder"] }),
      lesson({ path: "brain/lessons/b.md", appliesTo: ["reviewers"] }),
      lesson({ path: "brain/lessons/c.md", appliesTo: ["all"] }),
      lesson({ path: "brain/lessons/d.md", appliesTo: ["builder"], status: "retired" }),
      lesson({ path: "brain/lessons/e.md", appliesTo: ["builder"], status: "superseded by x.md" }),
    ];
    const paths = (machine: Parameters<typeof selectGuidance>[1]["machine"]) =>
      selectGuidance(lessons, { machine, text: "", limit: 6, maxChars: 1500 })
        .map((g) => g.path)
        .sort();
    expect(paths("builder")).toEqual(["brain/lessons/a.md", "brain/lessons/c.md"]);
    expect(paths("codeReviewer")).toEqual(["brain/lessons/b.md", "brain/lessons/c.md"]);
    expect(paths("securityReviewer")).toEqual(["brain/lessons/b.md", "brain/lessons/c.md"]);
    expect(paths("supervisor")).toEqual(["brain/lessons/c.md"]);
    expect(paths("normalizer")).toEqual([]);
    expect(paths("riskClassifier")).toEqual([]);
    expect(paths("brainWriter")).toEqual([]);
  });

  it("orders project first, then recent triggers, then score, then newest", () => {
    const lessons = [
      lesson({ path: "brain/lessons/f.md", layer: "factory", title: "Tests tests tests" }),
      lesson({ path: "brain/lessons/old.md", date: "2026-01-01" }),
      lesson({ path: "brain/lessons/new.md", date: "2026-12-01" }),
      lesson({ path: "brain/lessons/match.md", date: "2025-01-01", title: "Tests" }),
      lesson({ path: "brain/lessons/recent.md", date: "2024-01-01", trigger: "sig1" }),
    ];
    const out = selectGuidance(lessons, {
      machine: "builder",
      text: "fix the tests",
      limit: 10,
      maxChars: 5000,
      recentTriggers: ["sig1"],
    });
    expect(out.map((g) => g.path)).toEqual([
      "brain/lessons/recent.md",
      "brain/lessons/match.md",
      "brain/lessons/new.md",
      "brain/lessons/old.md",
      "brain/lessons/f.md",
    ]);
  });

  it("caps lines and characters and uses the first sentence (200 characters)", () => {
    const lessons = Array.from({ length: 10 }, (_, i) =>
      lesson({ path: `brain/lessons/${i}.md`, guidance: `${"Word ".repeat(60)}end. Second.` }),
    );
    const out = selectGuidance(lessons, { machine: "builder", text: "", limit: 6, maxChars: 1500 });
    expect(out.length).toBeLessThanOrEqual(6);
    expect(out.map(renderGuidanceLine).join("\n").length).toBeLessThanOrEqual(1500);
    expect(out[0]?.text.length).toBeLessThanOrEqual(200);
    expect(
      selectGuidance(lessons, { machine: "builder", text: "", limit: 6, maxChars: 300 }).length,
    ).toBe(1);
    expect(
      selectGuidance(lessons, { machine: "builder", text: "", limit: 2, maxChars: 9000 }).length,
    ).toBe(2);
    expect(firstSentence('Run "npm test". Do not use npx.')).toBe('Run "npm test".');
    expect(firstSentence("No period here")).toBe("No period here");
  });

  it("maps machines to lesson audiences", () => {
    expect(lessonAudienceOf("uiReviewer")).toBe("reviewers");
    expect(lessonAudienceOf("approver")).toBe("approver");
    expect(lessonAudienceOf("previewNote")).toBeUndefined();
  });
});

describe("rankDecisions (K9)", () => {
  it("keeps accepted and proposed only, project first, then score, then newest, with a cap", () => {
    const decisions = [
      dec({
        id: "0001",
        layer: "factory",
        path: "brain/decisions/0001-f.md",
        title: "Notes storage",
      }),
      dec({ id: "0002", title: "Old" }),
      dec({ id: "0003", title: "Notes storage" }),
      dec({ id: "0004", title: "Newest", status: "proposed" }),
      dec({ id: "0005", title: "Gone", status: "superseded by 0006" }),
      dec({ id: "0006", title: "Withdrawn", status: "withdrawn (T-0001 reverted)" }),
    ];
    const all = rankDecisions(decisions, { text: "where are notes stored", limit: 40 });
    expect(all.decisions.map((d) => d.id)).toEqual(["0003", "0004", "0002", "0001"]);
    expect(all.omitted).toBe(0);
    const cut = rankDecisions(decisions, { text: "", limit: 2 });
    expect(cut.decisions.map((d) => d.id)).toEqual(["0004", "0003"]);
    expect(cut.omitted).toBe(2);
  });

  it("prints 40 of 41 decisions and counts one omitted", () => {
    const many = Array.from({ length: 41 }, (_, i) => dec({ id: String(i + 1).padStart(4, "0") }));
    const r = rankDecisions(many, { text: "", limit: 40 });
    expect(r.decisions).toHaveLength(40);
    expect(r.omitted).toBe(1);
  });
});

describe("scoring", () => {
  it("scores an inactive entry a quarter, at least 1 when it matched", () => {
    const e = { title: "Postgres", tags: ["db"], text: "postgres postgres", status: "accepted" };
    expect(scoreEntry(e, ["postgres"])).toBe(5);
    expect(scoreEntry({ ...e, status: "superseded by 0002" }, ["postgres"])).toBe(1);
    expect(scoreEntry({ ...e, status: "retired" }, ["db", "postgres"])).toBe(2);
    expect(scoreEntry({ ...e, status: "retired" }, ["nothing"])).toBe(0);
    expect(isInactiveStatus("Withdrawn (T-0001 reverted)")).toBe(true);
    expect(isInactiveStatus("active")).toBe(false);
    expect(isInactiveStatus(undefined)).toBe(false);
  });

  it("ranks an inactive entry below an active one with the same words", () => {
    const base = { layer: "project" as const, tags: [], text: "store notes in json" };
    const r = searchEntries(
      [
        { ...base, path: "brain/lessons/a.md", title: "Notes", status: "retired" },
        { ...base, path: "brain/lessons/b.md", title: "Notes", status: "active" },
      ],
      { query: "notes json" },
    );
    expect(r.results.map((h) => h.path)).toEqual(["brain/lessons/b.md", "brain/lessons/a.md"]);
  });

  it("measures word overlap", () => {
    expect(wordOverlap("a b c d", "a b c d")).toBe(1);
    expect(wordOverlap("a b", "c d")).toBe(0);
    expect(wordOverlap("", "")).toBe(0);
    expect(wordOverlap("a b c d e", "a b c d")).toBe(0.8);
  });
});
