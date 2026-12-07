import { findLeaksIn, LeakError, type RunLog, type Task } from "@apptoria/core";
import { appendEvent } from "./transitions.js";

export type PublishDeps = {
  runLog: RunLog;
  /** Model ids and provider names from the loaded factory config, forbidden in client content. */
  internalTerms: string[];
  now: () => Date;
};

/**
 * The only way a client artifact is written (design 8.1). Runs the leak filter with the config
 * model ids and provider names as extra terms and the task description as the requester's text,
 * then writes with audience `client`. On a leak nothing is written, a `notice` event lists the rules and excerpts,
 * and `LeakError` is thrown; the driver moves the task to `blocked`.
 */
export async function writeClientArtifact(
  deps: PublishDeps,
  task: Task,
  path: string,
  content: string | object,
): Promise<void> {
  const leaks = findLeaksIn(content, {
    extraTerms: deps.internalTerms,
    requesterText: task.description,
  });
  const ref = { tenantId: task.tenantId, taskId: task.id };
  if (leaks.length > 0) {
    await appendEvent(
      deps.runLog,
      task,
      {
        type: "notice",
        note: `Leak filter blocked ${path}`,
        data: {
          path,
          rules: [...new Set(leaks.map((l) => l.rule))],
          excerpts: leaks.slice(0, 10).map((l) => l.excerpt),
        },
      },
      deps.now,
    );
    throw new LeakError(leaks);
  }
  if (typeof content === "string") {
    await deps.runLog.writeText(ref, path, content, "client");
  } else {
    await deps.runLog.writeJson(ref, path, content, "client");
  }
}

/** Note for a task blocked by the leak filter. */
export function leakNote(error: LeakError): string {
  return `Leak filter: ${[...new Set(error.leaks.map((l) => l.rule))].join(", ")}`;
}
