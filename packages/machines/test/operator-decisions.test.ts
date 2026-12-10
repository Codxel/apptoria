import type { AgentToolServer, Finding, Review, ReviewBundle, ReviewerKind } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import {
  approverCall,
  builderCall,
  operatorDecisionsBlock,
  reviewerCall,
  withoutAccepted,
} from "../src/index.js";
import { planCall } from "../src/supervisor/prompt.js";
import { validatePlan } from "../src/supervisor/validate.js";
import { allowAll, analysis, brain, spec, task } from "./fixtures.js";

/** Milestone 8 design items 1 to 4 in the prompts and validators of the machines. */

const brainServer: AgentToolServer = { name: "brain", tools: [] };

function finding(id: string, severity: Finding["severity"]): Finding {
  return { id, severity, title: `${id} title`, detail: "detail", scopeChange: false };
}

function review(kind: ReviewerKind, findings: Finding[] = []): Review {
  return {
    schemaVersion: 1,
    taskId: "T-0001",
    reviewer: kind,
    round: 1,
    headSha: "abc",
    status: "completed",
    evidence: "diff",
    decidedBy: "model",
    summary: `${kind} summary`,
    findings,
  };
}

const bundle: ReviewBundle = {
  schemaVersion: 1,
  taskId: "T-0001",
  round: 2,
  baseSha: "base",
  headSha: "abc",
  branch: "factory/T-0001-orders",
  files: [],
  changedSinceLastReview: [],
  diffPath: "04-review/round-2/diff.patch",
  ci: [],
  ui: { hasUi: true, reason: "UI files", screenshots: "captured" },
};

const decisions = [
  { at: "2026-12-01T10:00:00.000Z", text: "Keep the old export format." },
  { at: "2026-12-02T09:00:00.000Z", text: "The admin page may stay without pagination." },
];

describe("operator decisions block (item 3)", () => {
  it("lists every decision oldest first with its date, and the rule", () => {
    const block = operatorDecisionsBlock(decisions);
    expect(block).toContain("Operator decisions:");
    expect(block).toContain("are final for this task");
    expect(block).toContain("for a security problem a decision does not mention");
    expect(block.indexOf("2026-12-01: Keep the old export format.")).toBeLessThan(
      block.indexOf("2026-12-02: The admin page may stay without pagination."),
    );
  });

  it("is empty without decisions and shows a missing date as is", () => {
    expect(operatorDecisionsBlock([])).toBe("");
    expect(operatorDecisionsBlock(undefined)).toBe("");
    expect(operatorDecisionsBlock([{ at: "date unknown", text: "Old note." }])).toContain(
      "- date unknown: Old note.",
    );
  });
});

describe("reviewer prompt (items 1 and 3)", () => {
  const call = (extra: Partial<Parameters<typeof reviewerCall>[0]> = {}) =>
    reviewerCall({
      kind: "ui",
      task,
      spec,
      bundle,
      diff: "",
      brain,
      previousFindings: [],
      cwd: "/ws",
      tools: ["Read"],
      guard: allowAll,
      toolServers: [brainServer],
      ...extra,
    });

  it("carries the Operator decisions", () => {
    expect(call({ operatorDecisions: decisions }).prompt).toContain(
      "2026-12-02: The admin page may stay without pagination.",
    );
    expect(call().prompt).not.toContain("<operator_decisions>");
  });

  it("names the pages that could not be captured and the plan's notes", () => {
    const prompt = call({
      screenshots: {
        dir: "/shots",
        shots: [{ file: "orders-desktop.png", page: "orders", viewport: "desktop" }],
        notCaptured: ["orders-42 (mobile) http://127.0.0.1:5000/orders/42: not captured: HTTP 404"],
        notes: [{ page: "orders", route: "/orders", note: "The empty state" }],
      },
    }).prompt;
    expect(prompt).toContain("These pages could not be captured");
    expect(prompt).toContain("not captured: HTTP 404");
    expect(prompt).toContain("<capture_notes>");
    expect(prompt).toContain("The empty state");
  });
});

describe("approver prompt with accepted findings (items 3 and 4)", () => {
  const reviews = [review("security"), review("code", [finding("CODE-2", "medium")])];
  const call = approverCall({
    task,
    spec,
    round: 2,
    maxRounds: 3,
    reviews,
    bundle: { ci: [] },
    previousVerdicts: [],
    accepted: [
      {
        id: "CODE-1",
        reviewer: "code",
        severity: "high",
        title: "Odd name",
        file: "src/a.ts",
        reason: "Glossary term",
      },
    ],
    operatorDecisions: decisions,
    brain,
    cwd: "/ws",
    guard: allowAll,
    toolServers: [brainServer],
  });

  it("shows the accepted findings and the Operator decisions", () => {
    expect(call.prompt).toContain("<accepted_by_operator>");
    expect(call.prompt).toContain("Glossary term");
    expect(call.prompt).toContain("<operator_decisions>");
    const system = (call.systemPrompt as { text: string }).text;
    expect(system).toContain("A finding accepted by the Operator is closed for this task");
  });

  it("validates as if entries for accepted findings were not there", async () => {
    expect(
      await call.validate?.({
        decision: "changes_requested",
        changes: [
          { findingId: "CODE-1", instruction: "Rename." },
          { findingId: "CODE-2", instruction: "Fix." },
        ],
        waived: [],
        reasoning: "r",
      }),
    ).toEqual([]);
    // Only the accepted finding asked for: the answer counts as an approval of the rest.
    expect(
      await call.validate?.({
        decision: "changes_requested",
        changes: [{ findingId: "CODE-1", instruction: "Rename." }],
        waived: [{ findingId: "CODE-2", reason: "minor" }],
        reasoning: "r",
      }),
    ).toEqual([]);
  });

  it("withoutAccepted drops the entries and turns an empty change request into an approval", () => {
    const out = withoutAccepted(
      {
        decision: "changes_requested",
        changes: [{ findingId: "CODE-1", instruction: "Rename." }],
        waived: [{ findingId: "CODE-1", reason: "dup" }],
        reasoning: "r",
      },
      new Set(["CODE-1"]),
    );
    expect(out).toMatchObject({ decision: "approve", changes: [], waived: [] });
    const kept = withoutAccepted(
      {
        decision: "changes_requested",
        changes: [{ findingId: "CODE-2", instruction: "Fix." }],
        waived: [],
        reasoning: "r",
      },
      new Set(["CODE-1"]),
    );
    expect(kept.decision).toBe("changes_requested");
  });
});

describe("builder fix prompt (item 3)", () => {
  const base = {
    task,
    spec,
    attempt: 1,
    verifyCommands: { test: "npm test" },
    cwd: "/ws",
    guard: allowAll,
    tools: ["Read"],
  };
  const changes = [
    {
      findingId: "SEC-1",
      reviewer: "security" as const,
      severity: "high" as const,
      title: "t",
      detail: "d",
      instruction: "Validate the input.",
    },
  ];

  it("lists low and info findings as also noted", () => {
    const call = builderCall({
      ...base,
      unit: {
        kind: "fix",
        round: 1,
        changes,
        alsoNoted: [
          { findingId: "CODE-3", file: "src/a.ts", line: "Long line" },
          { findingId: "UX-1", line: "Label could be clearer" },
        ],
      },
    });
    expect(call.prompt).toContain("Also noted by the reviewers (low or info). They do not block");
    expect(call.prompt).toContain("- CODE-3 src/a.ts: Long line\n- UX-1: Label could be clearer");
  });

  it("has no also noted section without such findings", () => {
    const call = builderCall({ ...base, unit: { kind: "fix", round: 1, changes } });
    expect(call.prompt).not.toContain("<also_noted>");
  });
});

describe("plan prompt and validation (items 1 and 2)", () => {
  it("explains captures and screenshot criteria", () => {
    const call = planCall({
      task,
      analysis: analysis(),
      history: [],
      brain,
      cwd: "/ws",
      factoryBrainDir: "/brain",
      guard: allowAll,
      tools: ["Read"],
      validate: async () => [],
    });
    const system = (call.systemPrompt as { text: string }).text;
    expect(system).toContain("List captures: the routes a reviewer must see on screen");
    expect(system).toContain("a dynamic route needs a real id that the seed data has");
    expect(system).toContain("At most 8 images: both counts 2");
    expect(system).toContain("cannot be captured: check it by test");
  });

  it("returns the screenshot problems to the supervisor's retry", async () => {
    const { schemaVersion: _s, taskId: _t, ...output } = spec;
    const errors = await validatePlan(
      {
        ...output,
        acceptanceCriteria: [
          {
            id: "AC1",
            text: "The list shows today's orders.",
            checkedBy: "screenshot",
            pointIds: [],
          },
          {
            id: "AC2",
            text: "Sorted by time.",
            checkedBy: "screenshot",
            pointIds: [],
            route: "/x",
          },
        ],
        increments: [{ id: "I1", title: "List", criteria: ["AC1", "AC2"], usable: true }],
        captures: [{ route: "/orders", viewport: "both" }],
      },
      { brainExists: async () => true },
    );
    expect(errors).toContainEqual(
      expect.stringContaining("AC1 is checked by screenshot but names no route"),
    );
    expect(errors).toContainEqual(
      expect.stringContaining(
        'AC2 is checked by screenshot on route "/x", which is not in captures',
      ),
    );
    const ok = await validatePlan(
      {
        ...output,
        acceptanceCriteria: [
          {
            id: "AC1",
            text: "The list shows today's orders.",
            checkedBy: "screenshot",
            pointIds: [],
            route: "/orders",
          },
        ],
        increments: [{ id: "I1", title: "List", criteria: ["AC1"], usable: true }],
        captures: [{ route: "/orders", viewport: "both" }],
      },
      { brainExists: async () => true },
    );
    expect(ok).toEqual([]);
  });
});
