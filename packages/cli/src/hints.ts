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
 * How to write a command so the Operator can paste it back (design 8.7, decision 0024):
 * `corepack pnpm apptoria` when started through a pnpm script under Corepack, `pnpm apptoria` under
 * plain pnpm, else `apptoria` (linked or run in the image). Hints always use the `apptoria` name,
 * also when the CLI was started through the old `factory` alias.
 */
export function commandPrefix(env: Record<string, string | undefined>): string {
  if (!env.npm_lifecycle_event) return "apptoria";
  return env.COREPACK_ROOT ? "corepack pnpm apptoria" : "pnpm apptoria";
}

/**
 * The notice printed on stderr when the CLI was started through the old `factory` name
 * (decision 0024), undefined otherwise. `script` is the pnpm script name and `bin` the base name
 * of the started file.
 */
export function aliasNotice(
  script: string | undefined,
  bin: string | undefined,
): string | undefined {
  const old = script === "factory" || /^factory(\.(cmd|ps1|exe))?$/i.test(bin ?? "");
  return old
    ? "Note: the command is now called apptoria; factory still works for now and will be removed later."
    : undefined;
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
    case "awaiting_turn": {
      // The note names the task ahead (milestone 7 design 9.2).
      const ahead = /\bbehind (T-\d+)/.exec(record.note ?? "")?.[1];
      return [
        `${ahead ? `Waits for ${ahead}. ` : "Waits for its turn. "}Details: ${prefix} turn ${id}`,
        `Or skip the turn: ${prefix} turn ${id} --skip`,
      ];
    }
    case "blocked": {
      // Milestone 8 item 31: a budget block gives the exact command its note carries (item 15).
      const addBudget = /resume T-\d+ --add-budget (\d+(?:\.\d+)?)/.exec(record.note ?? "")?.[1];
      if (addBudget !== undefined) {
        return [
          `Run: ${prefix} resume ${id} --add-budget ${addBudget}  (the budget ran out; nothing done so far is lost)`,
          `Or make the plan smaller first: ${prefix} resume ${id} --reduce-scope "<what to leave out>" (with --add-budget when needed)`,
          `Or: ${prefix} cancel ${id}`,
        ];
      }
      // A step that the budget cut in the middle, or a block written before milestone 8: the note
      // has the amounts but no command. Suggest what covers the overrun plus about one step.
      const exhausted = /Budget exhausted: spent \$(\d+(?:\.\d+)?) of \$(\d+(?:\.\d+)?)/.exec(
        record.note ?? "",
      );
      if (exhausted) {
        const over = Math.max(0, Number(exhausted[1]) - Number(exhausted[2]));
        const suggested = (Math.ceil(over * 2 - 1e-9) / 2 + 2).toFixed(2);
        return [
          `Run: ${prefix} resume ${id} --add-budget ${suggested}  (the budget ran out; a suggested amount, raise or lower it)`,
          `Or: ${prefix} cancel ${id}`,
        ];
      }
      return [
        `Run: ${prefix} resume ${id} to retry, optionally with --instructions "<what to change>" or --instructions-file <path>  (or ${prefix} cancel ${id})`,
        // Milestone 8 design item 4: a review finding the Operator considers fine is accepted.
        ...(/review rounds without approval|No commit since/.test(record.note ?? "")
          ? [
              `Or, when a finding is fine as it is: ${prefix} accept ${id} to list them, then ${prefix} accept ${id} <findingId> --reason "<why>"`,
            ]
          : []),
      ];
    }
    default:
      return [];
  }
}

/**
 * The next commands for a task with a running preview (milestone 6 design 11.2): open it, then
 * comment on it.
 */
export function previewHints(taskId: string, previewId: string, prefix: string): string[] {
  return [
    `Open it: ${prefix} preview ${taskId} --open ${previewId}`,
    `Comment: ${prefix} preview ${taskId} --feedback "<text>"`,
  ];
}
