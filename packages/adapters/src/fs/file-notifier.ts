import { appendFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { Notifier } from "@apptoria/core";

type Notice = { taskId: string; level: "info" | "warn" | "blocked"; message: string };

/** `Notifier` that appends `{ at, taskId, level, message }` lines to `runner/notices.jsonl`. */
export class FileNotifier implements Notifier {
  constructor(
    private readonly path: string,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async notify(n: Notice): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const line = {
      at: this.now().toISOString(),
      taskId: n.taskId,
      level: n.level,
      message: n.message,
    };
    await appendFile(this.path, `${JSON.stringify(line)}\n`, "utf8");
  }
}

/** Sends every notice to each notifier in turn; one failing does not stop the others. */
export class CompositeNotifier implements Notifier {
  constructor(private readonly notifiers: Notifier[]) {}

  async notify(n: Notice): Promise<void> {
    const results = await Promise.allSettled(this.notifiers.map((x) => x.notify(n)));
    const failed = results.find((r) => r.status === "rejected");
    if (failed && results.every((r) => r.status === "rejected")) {
      throw (failed as PromiseRejectedResult).reason;
    }
  }
}
