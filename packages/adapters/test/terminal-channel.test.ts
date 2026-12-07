import { PassThrough } from "node:stream";
import {
  AnswerSchema,
  type InternalQuestion,
  type InternalQuestionnaire,
  type Task,
  validateAnswers,
} from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { TerminalNotifier } from "../src/terminal/terminal-notifier.js";
import { TerminalRequesterChannel } from "../src/terminal/terminal-requester-channel.js";

const task: Task = {
  id: "T-0001",
  tenantId: "local",
  projectId: "demo",
  source: "manual",
  kind: "feature",
  title: "Add checkout",
  description: "",
  attachments: [],
  priority: "normal",
  requestedBy: "operator",
  budgetUsd: 10,
  previews: { mode: "off" },
  language: "en",
  createdAt: "2026-12-06T00:00:00.000Z",
};

function question(overrides: Partial<InternalQuestion> = {}): InternalQuestion {
  return {
    id: "Q1",
    topic: "Payments",
    question: "Which provider?",
    why_it_matters: "Fees differ.",
    type: "single",
    options: [
      { id: "a", text: "Stripe" },
      { id: "b", text: "PayPal" },
      { id: "c", text: "Both" },
    ],
    suggestion: ["a"],
    free_text: { label: "Anything else?" },
    if_unanswered: "We will use Stripe.",
    internal_reason: "No payment decision in the brain.",
    point_ids: ["P1"],
    impact: "high",
    ...overrides,
  };
}

function questionnaire(
  questions: InternalQuestion[],
  proposeClosing = false,
): InternalQuestionnaire {
  return {
    schemaVersion: 1,
    audience: "internal",
    taskId: "T-0001",
    round: 1,
    language: "en",
    questions,
    proposeClosing,
  };
}

function scripted(lines: string[], interactive = true) {
  const input = new PassThrough();
  const output = new PassThrough();
  let text = "";
  output.on("data", (d: Buffer) => {
    text += d.toString("utf8");
  });
  input.end(lines.map((l) => `${l}\n`).join(""));
  const channel = new TerminalRequesterChannel({ input, output, interactive });
  return { channel, out: () => text };
}

describe("TerminalRequesterChannel questionnaire", () => {
  it("takes the suggestion on Enter and shows the internal fields", async () => {
    const { channel, out } = scripted(["", ""]);
    const reply = await channel.askQuestionnaire({
      task,
      questionnaire: questionnaire([question()]),
    });
    expect(reply).toEqual({
      kind: "answered",
      answers: [{ id: "Q1", selection: ["a"], answered_by: "operator" }],
      unanswered: [],
    });
    const text = out();
    expect(text).toContain("Topic: Payments");
    expect(text).toContain("Which provider?");
    expect(text).toContain("Why it matters: Fees differ.");
    expect(text).toContain("Internal reason: No payment decision in the brain.");
    expect(text).toContain("a) Stripe (suggested)");
    expect(text).toContain("b) PayPal\n");
    expect(text).toContain("Choice [a] (letters, or - to leave unanswered): ");
    expect(text).toContain("Details (optional): ");
  });

  it("accepts letters plus details and re-asks on invalid input", async () => {
    const { channel, out } = scripted(["z", "a,b", "b", "Only in the EU"]);
    const reply = await channel.askQuestionnaire({
      task,
      questionnaire: questionnaire([question()]),
    });
    expect(reply).toEqual({
      kind: "answered",
      answers: [
        { id: "Q1", selection: ["b"], free_text: "Only in the EU", answered_by: "operator" },
      ],
      unanswered: [],
    });
    expect(out()).toContain("Unknown option: z");
    expect(out()).toContain("exactly one option");
  });

  it("leaves a question unanswered with - and prints if_unanswered", async () => {
    const { channel, out } = scripted(["-", ""]);
    const reply = await channel.askQuestionnaire({
      task,
      questionnaire: questionnaire([question()]),
    });
    expect(reply).toEqual({ kind: "answered", answers: [], unanswered: ["Q1"] });
    expect(out()).toContain("Left unanswered: We will use Stripe.");
  });

  it("keeps details given after -, as a free text answer", async () => {
    const { channel } = scripted(["-", "Use our existing bank"]);
    const reply = await channel.askQuestionnaire({
      task,
      questionnaire: questionnaire([question()]),
    });
    expect(reply).toEqual({
      kind: "answered",
      answers: [
        { id: "Q1", selection: [], free_text: "Use our existing bank", answered_by: "operator" },
      ],
      unanswered: [],
    });
  });

  it("handles multiple choice and several questions", async () => {
    const q2 = question({
      id: "Q2",
      topic: "Channels",
      type: "multiple",
      suggestion: ["a", "c"],
    });
    const { channel, out } = scripted(["", "", "a, c b", ""]);
    const q = questionnaire([question(), q2]);
    const reply = await channel.askQuestionnaire({ task, questionnaire: q });
    expect(reply).toEqual({
      kind: "answered",
      answers: [
        { id: "Q1", selection: ["a"], answered_by: "operator" },
        { id: "Q2", selection: ["a", "c", "b"], answered_by: "operator" },
      ],
      unanswered: [],
    });
    expect(out()).toContain("Choice [a,c] (letters, or - to leave unanswered): ");
    if (reply.kind === "answered") {
      for (const a of reply.answers) AnswerSchema.parse(a);
      expect(validateAnswers(q.questions, reply.answers, reply.unanswered)).toEqual([]);
    }
  });

  it("closes with the suggested assumptions on y", async () => {
    const q = questionnaire([question(), question({ id: "Q2" })], true);
    const { channel, out } = scripted(["y"]);
    const reply = await channel.askQuestionnaire({ task, questionnaire: q });
    expect(reply).toEqual({ kind: "answered", answers: [], unanswered: ["Q1", "Q2"] });
    expect(out()).toContain("Close with the suggested assumptions? [y/N] ");
  });

  it("asks each question when closing is declined", async () => {
    const q = questionnaire([question()], true);
    const { channel } = scripted(["", "", ""]);
    const reply = await channel.askQuestionnaire({ task, questionnaire: q });
    expect(reply).toEqual({
      kind: "answered",
      answers: [{ id: "Q1", selection: ["a"], answered_by: "operator" }],
      unanswered: [],
    });
  });

  it("defers when not interactive", async () => {
    const { channel, out } = scripted(["", ""], false);
    expect(
      await channel.askQuestionnaire({ task, questionnaire: questionnaire([question()]) }),
    ).toEqual({ kind: "deferred" });
    expect(out()).toBe("");
  });

  it("defers when input ends before every question is answered", async () => {
    const { channel } = scripted([""]);
    expect(
      await channel.askQuestionnaire({ task, questionnaire: questionnaire([question()]) }),
    ).toEqual({ kind: "deferred" });
  });
});

describe("TerminalRequesterChannel plan review", () => {
  const plan = {
    task,
    planInternalMd: "# Plan\n\n- Increment 1\n",
    approval: { required: true, reasons: ["auth" as const, "payments" as const] },
  };

  it("approves", async () => {
    const { channel, out } = scripted(["a"]);
    expect(await channel.reviewPlan(plan)).toEqual({ kind: "decided", decision: "approved" });
    expect(out()).toContain("# Plan");
    expect(out()).toContain("Approval required: auth, payments");
    expect(out()).toContain("[a]pprove, [r]efine, [c]ancel: ");
  });

  it("refines with required comments", async () => {
    const { channel } = scripted(["x", "r", "", "Split increment 1"]);
    expect(await channel.reviewPlan(plan)).toEqual({
      kind: "decided",
      decision: "refine",
      comments: "Split increment 1",
    });
  });

  it("cancels", async () => {
    const { channel } = scripted(["c"]);
    expect(await channel.reviewPlan(plan)).toEqual({ kind: "decided", decision: "cancelled" });
  });

  it("defers when not interactive", async () => {
    const { channel } = scripted(["a"], false);
    expect(await channel.reviewPlan(plan)).toEqual({ kind: "deferred" });
  });
});

describe("TerminalNotifier", () => {
  it("prints one labeled line", async () => {
    const output = new PassThrough();
    let text = "";
    output.on("data", (d: Buffer) => {
      text += d.toString("utf8");
    });
    const notifier = new TerminalNotifier({ output });
    await notifier.notify({ taskId: "T-0001", level: "blocked", message: "CI failed 3 times" });
    await notifier.notify({ taskId: "T-0001", level: "info", message: "Plan approved" });
    expect(text).toBe("[BLOCKED] T-0001: CI failed 3 times\n[info] T-0001: Plan approved\n");
  });
});
