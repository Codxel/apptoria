import type { Notifier } from "@apptoria/core";

const LABELS = { info: "info", warn: "warning", blocked: "BLOCKED" } as const;

/** `Notifier` that prints one line per notice to the Operator's terminal. */
export class TerminalNotifier implements Notifier {
  private readonly output: NodeJS.WritableStream;

  constructor(options: { output: NodeJS.WritableStream }) {
    this.output = options.output;
  }

  async notify(n: {
    taskId: string;
    level: "info" | "warn" | "blocked";
    message: string;
  }): Promise<void> {
    this.output.write(`[${LABELS[n.level]}] ${n.taskId}: ${n.message}\n`);
  }
}
