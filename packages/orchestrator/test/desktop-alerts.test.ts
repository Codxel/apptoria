import type { TaskRecord } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DesktopAlerts, dailySpendAlertText, taskAlertText } from "../src/index.js";
import { makeRunnerHarness, type RunnerHarness } from "./runner-helpers.js";

/** Milestone 8 item 28: what the runner shows on the desktop, and when. */

const record = (state: TaskRecord["state"], over: Record<string, unknown> = {}): TaskRecord =>
  ({
    task: {
      id: "T-0007",
      title: "Greeting",
      language: "en",
      ...over,
    },
    state,
    updatedAt: "2026-12-06T10:00:00.000Z",
    dispatch: "runner",
  }) as unknown as TaskRecord;

describe("taskAlertText", () => {
  it("is short, uses the display title, and carries the next command", () => {
    const shown = record("awaiting_answers", { displayTitle: "A greeting on the home page" });
    expect(taskAlertText("answers", shown, { prefix: "apptoria" })).toEqual({
      title: "T-0007 has questions for you",
      body: "A greeting on the home page. Run: apptoria answer T-0007",
    });
    expect(taskAlertText("plan", record("plan_review"), { prefix: "p" }).body).toBe(
      "Greeting. Run: p plan T-0007 --show",
    );
    expect(taskAlertText("merge", record("human_review"), { prefix: "p" }).body).toBe(
      "Greeting. Run: p review T-0007",
    );
    expect(
      taskAlertText("preview", record("building"), { prefix: "p", previewId: "P2" }).body,
    ).toBe("Greeting. Run: p preview T-0007 --open P2");
    expect(taskAlertText("done", record("done"), { prefix: "p" }).title).toBe("T-0007 is done");
  });

  it("names the exact command of a block", () => {
    const text = taskAlertText("blocked", record("blocked"), {
      prefix: "p",
      hint: "Run: p resume T-0007 --add-budget 1.00  (the budget ran out; nothing done so far is lost)",
    });
    expect(text.title).toBe("T-0007 is blocked");
    expect(text.body).toContain("Run: p resume T-0007 --add-budget 1.00");
  });

  it("speaks the task language", () => {
    const es = taskAlertText("answers", record("awaiting_answers", { language: "es" }), {
      prefix: "p",
    });
    expect(es).toEqual({
      title: "T-0007 tiene preguntas para ti",
      body: "Greeting. Ejecuta: p answer T-0007",
    });
  });

  it("warns about the daily spend with the cost command", () => {
    expect(dailySpendAlertText(24.5, 30, "p")).toEqual({
      title: "Today's spend passed 80% of the daily cap",
      body: "$24.50 of $30.00. New tasks wait at the cap. Run: p cost",
    });
  });
});

describe("DesktopAlerts", () => {
  const shown: { title: string; body: string }[] = [];
  const notifier = { show: async (n: { title: string; body: string }) => void shown.push(n) };
  let now = new Date(2026, 11, 6, 9, 0);
  let spent = 0;
  const clock = {
    now: () => now,
    startOfLocalDay: (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()),
  };
  const alerts = () =>
    new DesktopAlerts({
      tenantId: "local",
      notifier,
      clock,
      prefix: "p",
      ledger: { total: async () => spent },
      dailyCapUsd: 30,
      hints: (r) => [`Run: p resume ${r.task.id}`],
    });
  beforeEach(() => {
    shown.length = 0;
    now = new Date(2026, 11, 6, 9, 0);
    spent = 0;
  });

  it("notifies only states where the Operator acts, a block, or done", async () => {
    const a = alerts();
    for (const state of [
      "awaiting_answers",
      "plan_review",
      "human_review",
      "blocked",
      "done",
      "building",
      "awaiting_turn",
      "cancelled",
    ] as const) {
      await a.settled(record(state));
    }
    expect(shown.map((s) => s.title)).toEqual([
      "T-0007 has questions for you",
      "T-0007: a plan to approve",
      "T-0007: ready for your merge approval",
      "T-0007 is blocked",
      "T-0007 is done",
    ]);
    expect(shown[3]?.body).toBe("Greeting. Run: p resume T-0007");
  });

  it("warns once per local day when the spend passes 80 percent of the cap", async () => {
    const a = alerts();
    spent = 23.99;
    await a.tick();
    expect(shown).toHaveLength(0);
    spent = 24;
    await a.tick();
    spent = 29;
    await a.tick();
    expect(shown).toHaveLength(1);
    now = new Date(2026, 11, 7, 0, 5);
    await a.tick();
    expect(shown).toHaveLength(2);
  });

  it("never throws when the notifier fails", async () => {
    const logs: string[] = [];
    const failing = new DesktopAlerts({
      tenantId: "local",
      notifier: {
        show: async () => {
          throw new Error("no desktop");
        },
      },
      clock,
      prefix: "p",
      log: (l) => logs.push(l),
    });
    await failing.settled(record("done"));
    expect(logs).toEqual(["Desktop notification failed: no desktop"]);
  });
});

describe("the runner sends the alerts", () => {
  let h: RunnerHarness;
  beforeEach(async () => {
    h = await makeRunnerHarness();
  });
  afterEach(async () => {
    await h.close();
  });

  it("notifies when a worker settles at a wait and ticks the spend check", async () => {
    const settled: string[] = [];
    let ticks = 0;
    h.deps.alerts = {
      settled: async (r) => void settled.push(`${r.task.id} ${r.state}`),
      tick: async () => {
        ticks += 1;
      },
    };
    const id = await h.task();
    await h.tick();
    await h.store.transition("local", id, "queued", "awaiting_answers");
    h.runner.worker(id).finish({ kind: "settled" });
    await h.tick();
    expect(settled).toEqual([`${id} awaiting_answers`]);
    expect(ticks).toBeGreaterThanOrEqual(2);
  });
});
