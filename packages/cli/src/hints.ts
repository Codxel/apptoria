import type { TaskRecord } from "@apptoria/core";

/**
 * How to write a factory command so the Operator can paste it back (design 8.7):
 * `corepack pnpm factory` when started through a pnpm script under Corepack, `pnpm factory` under
 * plain pnpm, else `factory` (linked or run in the image).
 */
export function commandPrefix(env: Record<string, string | undefined>): string {
  if (!env.npm_lifecycle_event) return "factory";
  return env.COREPACK_ROOT ? "corepack pnpm factory" : "pnpm factory";
}

/** The next commands for a task in this state, written with `prefix`. Empty when none. */
export function nextStepHints(record: TaskRecord, prefix: string): string[] {
  const id = record.task.id;
  switch (record.state) {
    case "awaiting_answers":
      return [
        `Run: ${prefix} resume ${id}  (answer in the terminal)`,
        `Or: ${prefix} answer ${id} --template answers.json, edit the file, then ${prefix} answer ${id} --answers answers.json`,
      ];
    case "plan_review":
      return [
        `Run: ${prefix} resume ${id}  (review in the terminal)`,
        `Or: ${prefix} plan ${id} --show, then ${prefix} plan ${id} --approve or --refine "<comments>"`,
      ];
    case "risk":
    case "human_review":
      return [
        `Run: ${prefix} review ${id}  (the change, its reviews, and the verdicts)`,
        `Then: ${prefix} approve ${id} to merge it into the default branch, or ${prefix} reject ${id} --comments "<what to change>"`,
      ];
    case "blocked":
      return [
        `Run: ${prefix} resume ${id} to retry, optionally with --instructions "<what to change>" or --instructions-file <path>  (or ${prefix} cancel ${id})`,
      ];
    default:
      return [];
  }
}
