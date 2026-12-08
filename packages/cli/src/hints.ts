import {
  GATE_BLOCKER_TEXT,
  type GateBlocker,
  RiskGateCheckSchema,
  type RiskLevel,
  type RunLog,
  type TaskRecord,
  type TaskRef,
} from "@apptoria/core";

/**
 * How to write a factory command so the Operator can paste it back (design 8.7):
 * `corepack pnpm factory` when started through a pnpm script under Corepack, `pnpm factory` under
 * plain pnpm, else `factory` (linked or run in the image).
 */
export function commandPrefix(env: Record<string, string | undefined>): string {
  if (!env.npm_lifecycle_event) return "factory";
  return env.COREPACK_ROOT ? "corepack pnpm factory" : "pnpm factory";
}

/** What the recorded `risk-gate` check says about a task (milestone 4 design section 9). */
export type RiskMark = { level: RiskLevel; blockers: GateBlocker[] };

/** The latest `06-risk/risk-gate.json` of a task, undefined when none was recorded. */
export async function readRiskMark(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
): Promise<RiskMark | undefined> {
  const raw = await runLog.readJson(ref, "06-risk/risk-gate.json").catch(() => undefined);
  const check = RiskGateCheckSchema.safeParse(raw);
  return check.success ? { level: check.data.risk, blockers: check.data.blockers } : undefined;
}

/** `[risk high]`, `[risk medium]`, or `[risk low: <why it did not merge on its own>]`. */
export function riskMarker(mark: RiskMark): string {
  if (mark.level !== "low") return `[risk ${mark.level}]`;
  const first = mark.blockers[0];
  return first ? `[risk low: ${GATE_BLOCKER_TEXT[first]}]` : "[risk low]";
}

/** Whether a task note says brain entries wait for the Operator (milestone 5 design 6.5). */
export function noteSaysBrainWaiting(note: string | undefined): boolean {
  return /\bwaits? for your approval: \S*\s*brain show T-\d+/.test(note ?? "");
}

/**
 * The next commands for a task in this state, written with `prefix`. Empty when none. `risk`,
 * when known, goes into the first line of a task waiting at `human_review`. For a `done` task,
 * `brainWaiting` says whether brain entries wait for the Operator (default: what the note says).
 */
export function nextStepHints(
  record: TaskRecord,
  prefix: string,
  risk?: RiskLevel,
  brainWaiting?: boolean,
): string[] {
  const id = record.task.id;
  switch (record.state) {
    case "done":
      if (!(brainWaiting ?? noteSaysBrainWaiting(record.note))) return [];
      return [
        `Run: ${prefix} brain show ${id}  (the brain entries waiting for you)`,
        `Then: ${prefix} brain approve ${id}, or ${prefix} brain reject ${id} --comments "<why>"`,
      ];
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
    case "human_review":
      return [
        `Run: ${prefix} review ${id}  (${risk ? `risk ${risk}: ` : ""}the change, its reviews, and the verdicts)`,
        `Then: ${prefix} approve ${id} to merge it into the default branch, or ${prefix} reject ${id} --comments "<what to change>"`,
      ];
    case "risk":
      // A task handed to the runner is classified there; only a manual one waits for you.
      if (record.dispatch === "runner") return [];
      return [
        `Run: ${prefix} review ${id}  (the change, its reviews, and the verdicts)`,
        `Then: ${prefix} approve ${id} to merge it into the default branch, or ${prefix} reject ${id} --comments "<what to change>"`,
        `Or: ${prefix} resume ${id} to classify it and let a low-risk change merge on its own`,
      ];
    case "blocked":
      return [
        `Run: ${prefix} resume ${id} to retry, optionally with --instructions "<what to change>" or --instructions-file <path>  (or ${prefix} cancel ${id})`,
      ];
    default:
      return [];
  }
}
