import type { TaskRecord } from "@apptoria/core";
import { dailyCapWithSource } from "@apptoria/orchestrator";
import { describe, expect, it } from "vitest";
import { capLine } from "../src/cost-command.js";
import { nextStepHints } from "../src/hints.js";
import { liveNote, localTime, renderStatus, renderTaskDetail, wrapText } from "../src/status.js";
import { reducedPlanLines } from "../src/task-command.js";
import { waitsBehindText } from "../src/turn-view.js";

/** Milestone 8 items 31 and 32: a faithful `status`. */

const task = (over: Record<string, unknown> = {}) => ({
  id: "T-0009",
  tenantId: "local",
  projectId: "demo",
  source: "manual",
  kind: "feature",
  title: "Demo",
  description: "",
  attachments: [],
  priority: "normal",
  requestedBy: "operator",
  budgetUsd: 3,
  previews: { mode: "off" },
  language: "en",
  createdAt: "2026-12-06T00:00:00.000Z",
  ...over,
});
const record = (state: TaskRecord["state"], note?: string, over = {}): TaskRecord =>
  ({
    task: task(over),
    state,
    updatedAt: "2026-12-06T10:00:00.000Z",
    dispatch: "manual",
    ...(note ? { note } : {}),
  }) as TaskRecord;

describe("the daily cap (point 1)", () => {
  it("says where the cap comes from", () => {
    const config = { limits: { dailyBudgetUsd: 30 } } as never;
    expect(dailyCapWithSource(config, {})).toEqual({ capUsd: 30, source: "config" });
    expect(dailyCapWithSource(config, { dailyBudgetUsd: 12 })).toEqual({
      capUsd: 12,
      source: "env",
    });
    expect(dailyCapWithSource(config, { dailyBudgetUsd: 0 })).toEqual({ source: "env" });
    expect(dailyCapWithSource({ limits: {} } as never, {})).toEqual({ source: "default" });
    expect(dailyCapWithSource(undefined, {})).toEqual({ source: "default" });
  });

  it("shows the runner's cap, else this shell's marked as such", () => {
    const shell = { capUsd: 30, source: "config" };
    expect(capLine(3.2, { runner: { capUsd: 12, source: "env" }, runnerLive: true, shell })).toBe(
      "Today: $3.20 of $12.00 (the runner's cap, from APPTORIA_DAILY_BUDGET_USD)",
    );
    expect(capLine(3.2, { runner: { source: "default" }, runnerLive: true, shell })).toBe(
      "Today: $3.20 (no daily cap) (the runner's cap, from no setting)",
    );
    expect(capLine(3.2, { runnerLive: false, shell })).toBe(
      "Today: $3.20 of $30.00 (this shell; no runner)",
    );
    expect(capLine(0, { runnerLive: true, shell })).toContain(
      "this shell; the runner did not record its cap",
    );
  });
});

describe("a budget block (point 2)", () => {
  it("shows the exact resume --add-budget command first", () => {
    const blocked = record(
      "blocked",
      "Budget exhausted: spent $0.53 of $0.53. Nothing done so far is lost. Run: apptoria resume T-0009 --add-budget 0.50",
    );
    expect(nextStepHints(blocked, "corepack pnpm apptoria")[0]).toBe(
      "Run: corepack pnpm apptoria resume T-0009 --add-budget 0.50  (the budget ran out; nothing done so far is lost)",
    );
    expect(nextStepHints(record("blocked", "CI failed"), "apptoria")[0]).toContain(
      "resume T-0009 to retry",
    );
  });

  it("suggests an amount when an older note has no command", () => {
    const old = record("blocked", "Budget exhausted: spent $12.78 of $12.50");
    expect(nextStepHints(old, "apptoria")[0]).toBe(
      "Run: apptoria resume T-0009 --add-budget 2.50  (the budget ran out; a suggested amount, raise or lower it)",
    );
  });
});

describe("a long question (point 3)", () => {
  const question = `Builder needs clarification: ${"Should the export include archived orders and their shipments, or only open ones? ".repeat(4)}`;

  it("wraps a long text in full", () => {
    const lines = wrapText(question, 60, "  ");
    expect(lines.length).toBeGreaterThan(3);
    expect(lines.every((l) => l.length <= 60)).toBe(true);
    expect(lines.map((l) => l.trim()).join(" ")).toBe(question.trim());
    expect(wrapText("short")).toEqual(["short"]);
  });

  it("shows the whole question in the board and the detail view", () => {
    const board = renderStatus([record("blocked", question.trim())]);
    expect(board.replace(/\s+/g, " ")).toContain(question.trim());
    const detail = renderTaskDetail({ record: record("blocked", question.trim()), denied: [] });
    expect(detail.replace(/\s+/g, " ")).toContain(question.trim());
  });
});

describe("brain entries that still wait (point 4)", () => {
  const note =
    "Merged; recorded 1 lesson; 1 decision waits for your approval: apptoria brain show T-0009";

  it("recounts from the index, and drops the part when nothing waits", () => {
    const done = record("done", note);
    expect(liveNote(done, { brainWaiting: "1 decision" })).toBe(note);
    expect(liveNote(done, { brainWaiting: "" })).toBe("Merged; recorded 1 lesson");
    expect(liveNote(done, { brainWaiting: "2 decisions" })).toBe(
      "Merged; recorded 1 lesson; 2 decisions wait for your approval: apptoria brain show T-0009",
    );
    expect(
      liveNote(
        record("done", "Merged; 1 decision waits for your approval: apptoria brain show T-0009"),
        {
          brainWaiting: "",
        },
      ),
    ).toBe("Merged; no brain entry waits");
    expect(liveNote(done, {})).toBe(note);
  });

  it("gives no brain hint to a merged task whose entries were approved", () => {
    const board = renderStatus(
      [record("done", note)],
      new Map([["T-0009", { brainWaiting: "" }]]),
      "apptoria",
    );
    expect(board).toContain("[Merged; recorded 1 lesson]");
    expect(board).not.toContain("waits for your approval");
  });
});

describe("one turn line (point 5)", () => {
  it("names the live blocker and this task's overlapping files", () => {
    expect(waitsBehindText({ taskId: "T-0041", paths: ["a.ts"] }, "human_review")).toBe(
      "behind T-0041 (human_review, waits for you) for a.ts",
    );
    const waiting = record("awaiting_turn", "Waits for its turn behind T-0040: old.ts");
    const turns = [
      {
        claim: { taskId: "T-0009", projectId: "demo" } as never,
        blockers: [{ taskId: "T-0041", seq: 1, status: "holding" as const, paths: ["src/a.ts"] }],
      },
    ];
    expect(liveNote(waiting, { turns, stateOf: () => "reviewing" })).toBe(
      "Waits for its turn behind T-0041 (reviewing) for src/a.ts",
    );
    const board = renderStatus([waiting], new Map(), "apptoria", {
      leases: [],
      now: new Date(),
      turns,
    });
    expect(board).not.toContain("T-0040");
    expect(board).not.toContain("old.ts");
  });
});

describe("local times (point 6) and the display title (item 32)", () => {
  it("shows every time as YYYY-MM-DD HH:MM in local time", () => {
    const iso = "2026-12-06T10:05:00.000Z";
    const d = new Date(iso);
    const pad = (n: number) => String(n).padStart(2, "0");
    const expected = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    expect(localTime(iso)).toBe(expected);
    const detail = renderTaskDetail({ record: record("blocked", "x"), denied: [] });
    expect(detail).toContain(`(since ${localTime("2026-12-06T10:00:00.000Z")})`);
    expect(detail).not.toContain("T10:00:00");
  });

  it("shows the display title with the task title below it", () => {
    const shown = record("building", undefined, { displayTitle: "A greeting in the app" });
    const detail = renderTaskDetail({ record: shown, denied: [] });
    expect(detail.split("\n")[0]).toBe("T-0009  demo  A greeting in the app");
    expect(detail).toContain("Task title: Demo");
    expect(renderStatus([shown])).toContain("T-0009  demo  A greeting in the app");
  });
});

describe("resume --reduce-scope output (decision 0030)", () => {
  it("prints the new version, what is kept, dropped, and shrunk, and that no approval is needed", () => {
    expect(
      reducedPlanLines("T-0009", {
        fromVersion: 1,
        planVersion: 2,
        built: [{ id: "I1", title: "Status filter" }],
        dropped: [{ id: "I3", title: "Saved filters" }],
        shrunk: [
          { id: "I2", title: "Date filter", removedCriteria: ["AC3"], narrowedCriteria: ["AC2"] },
        ],
        droppedCriteria: ["AC3", "AC4"],
        toReview: false,
      }),
    ).toEqual([
      "Reduced the plan of T-0009: v1 to v2. No new plan approval is needed: it only makes the plan you approved smaller.",
      "Built and kept: I1 Status filter",
      "Dropped: I3 Saved filters",
      "Shrunk: I2 Date filter (criteria left out: AC3; narrowed: AC2)",
      "Acceptance criteria left out: AC3, AC4",
    ]);
  });

  it("offers the reduction next to the add-budget command of a budget block", () => {
    const blocked = record(
      "blocked",
      "Budget reserve: the next step (build) needs about $3.00 and $1.00 is left. Nothing done so far is lost. Run: apptoria resume T-0009 --add-budget 2.00",
    );
    expect(nextStepHints(blocked, "apptoria")[1]).toBe(
      'Or make the plan smaller first: apptoria resume T-0009 --reduce-scope "<what to leave out>" (with --add-budget when needed)',
    );
  });
});
