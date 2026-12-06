import { createInterface } from "node:readline/promises";
import type {
  Answer,
  ApprovalReason,
  InternalQuestion,
  InternalQuestionnaire,
  PlanReply,
  QuestionnaireReply,
  RequesterChannel,
  Task,
} from "@apptoria/core";

export type TerminalRequesterChannelOptions = {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  /** False when input is not a TTY or `--no-input` was passed: every prompt is deferred. */
  interactive: boolean;
};

/** Thrown inside a session when input ends before the Operator answered. */
class InputClosed extends Error {}

type Session = {
  ask(prompt: string): Promise<string>;
  close(): void;
};

/** Parses `a`, `a,c`, `a c`, or `ac` into option letters. */
function parseLetters(text: string): string[] {
  return [...text.toLowerCase().replace(/[\s,;]+/g, "")];
}

/**
 * `RequesterChannel` for the Operator's terminal (design section 5.4). Shows the internal
 * questionnaire, since the Operator answers in phase 1. Each call opens its own readline
 * interface on the injected streams and closes it when done. If input ends early the call
 * returns `deferred`.
 */
export class TerminalRequesterChannel implements RequesterChannel {
  private readonly input: NodeJS.ReadableStream;
  private readonly output: NodeJS.WritableStream;
  private readonly interactive: boolean;

  constructor(options: TerminalRequesterChannelOptions) {
    this.input = options.input;
    this.output = options.output;
    this.interactive = options.interactive;
  }

  private print(line = ""): void {
    this.output.write(`${line}\n`);
  }

  private open(): Session {
    const rl = createInterface({ input: this.input, terminal: false, crlfDelay: Infinity });
    const lines = rl[Symbol.asyncIterator]();
    return {
      ask: async (prompt: string) => {
        this.output.write(prompt);
        const next = await lines.next();
        if (next.done) throw new InputClosed();
        return String(next.value).trim();
      },
      close: () => rl.close(),
    };
  }

  private async withSession<T>(fn: (s: Session) => Promise<T>, onClosed: T): Promise<T> {
    const session = this.open();
    try {
      return await fn(session);
    } catch (error) {
      if (error instanceof InputClosed) {
        this.print();
        this.print("Input closed; deferring.");
        return onClosed;
      }
      throw error;
    } finally {
      session.close();
    }
  }

  async askQuestionnaire(input: {
    task: Task;
    questionnaire: InternalQuestionnaire;
  }): Promise<QuestionnaireReply> {
    if (!this.interactive) return { kind: "deferred" };
    const { task, questionnaire } = input;
    return this.withSession<QuestionnaireReply>(
      async (s) => {
        this.print();
        this.print(`Questions for ${task.id}: ${task.title} (round ${questionnaire.round})`);
        if (questionnaire.closingNote) this.print(questionnaire.closingNote);
        const ids = questionnaire.questions.map((q) => q.id);
        if (questionnaire.proposeClosing) {
          const close = await s.ask("Close with the suggested assumptions? [y/N] ");
          if (/^y(es)?$/i.test(close)) {
            for (const q of questionnaire.questions) {
              this.print(`${q.id} left unanswered: ${q.if_unanswered}`);
            }
            return { kind: "answered", answers: [], unanswered: ids };
          }
        }
        const answers: Answer[] = [];
        const unanswered: string[] = [];
        const total = questionnaire.questions.length;
        for (const [index, question] of questionnaire.questions.entries()) {
          const answer = await this.askOne(s, question, index + 1, total);
          if (answer) answers.push(answer);
          else unanswered.push(question.id);
        }
        return { kind: "answered", answers, unanswered };
      },
      { kind: "deferred" },
    );
  }

  private async askOne(
    s: Session,
    q: InternalQuestion,
    n: number,
    total: number,
  ): Promise<Answer | undefined> {
    this.print();
    this.print(`${q.id} (${n} of ${total}) Topic: ${q.topic}`);
    this.print(q.question);
    this.print(`Why it matters: ${q.why_it_matters}`);
    this.print(`Internal reason: ${q.internal_reason}`);
    for (const option of q.options) {
      const mark = q.suggestion.includes(option.id) ? " (suggested)" : "";
      this.print(`  ${option.id}) ${option.text}${mark}`);
    }
    this.print(
      q.type === "single" ? "Pick one option." : "Pick one or more options, separated by commas.",
    );
    this.print(`Details: ${q.free_text.label}${q.free_text.hint ? ` (${q.free_text.hint})` : ""}`);

    const optionIds = q.options.map((o) => o.id);
    let selection: string[] | undefined;
    let skip = false;
    while (selection === undefined && !skip) {
      const raw = await s.ask(
        `Choice [${q.suggestion.join(",")}] (letters, or - to leave unanswered): `,
      );
      if (raw === "") {
        selection = [...q.suggestion];
      } else if (raw === "-") {
        skip = true;
      } else {
        const letters = [...new Set(parseLetters(raw))];
        const unknown = letters.filter((l) => !optionIds.includes(l));
        if (unknown.length > 0) {
          this.print(`Unknown option: ${unknown.join(", ")}. Use ${optionIds.join(", ")}.`);
        } else if (q.type === "single" && letters.length !== 1) {
          this.print("This question takes exactly one option.");
        } else {
          selection = letters;
        }
      }
    }
    const details = await s.ask("Details (optional): ");
    if (skip && details === "") {
      this.print(`Left unanswered: ${q.if_unanswered}`);
      return undefined;
    }
    return {
      id: q.id,
      selection: selection ?? [],
      ...(details !== "" ? { free_text: details } : {}),
      answered_by: "operator",
    };
  }

  async reviewPlan(input: {
    task: Task;
    planInternalMd: string;
    approval: { required: boolean; reasons: ApprovalReason[] };
  }): Promise<PlanReply> {
    if (!this.interactive) return { kind: "deferred" };
    const { task, planInternalMd, approval } = input;
    return this.withSession<PlanReply>(
      async (s) => {
        this.print();
        this.print(`Plan for ${task.id}: ${task.title}`);
        this.print();
        this.print(planInternalMd.trimEnd());
        this.print();
        this.print(
          approval.required
            ? `Approval required: ${approval.reasons.join(", ") || "no reason given"}`
            : "Approval not required.",
        );
        for (;;) {
          const choice = (await s.ask("[a]pprove, [r]efine, [c]ancel: ")).toLowerCase();
          if (choice === "a" || choice === "approve") {
            return { kind: "decided", decision: "approved" };
          }
          if (choice === "c" || choice === "cancel") {
            return { kind: "decided", decision: "cancelled" };
          }
          if (choice === "r" || choice === "refine") {
            let comments = "";
            while (comments === "") {
              comments = await s.ask("Comments (required): ");
            }
            return { kind: "decided", decision: "refine", comments };
          }
          this.print("Please answer a, r, or c.");
        }
      },
      { kind: "deferred" },
    );
  }
}
