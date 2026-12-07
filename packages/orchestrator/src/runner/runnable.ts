import { type TaskState, WAITING_STATES } from "@apptoria/core";
import { HANDLERS } from "../driver.js";

/**
 * States a working process can move forward without a human (design 4.1): every state with a
 * handler, minus the human waits. Only these are leased; `risk` and `automerge` have handlers
 * since milestone 4 and are runnable through this rule.
 */
export const RUNNABLE_STATES: readonly TaskState[] = (Object.keys(HANDLERS) as TaskState[]).filter(
  (state) => !WAITING_STATES.has(state),
);

const RUNNABLE = new Set(RUNNABLE_STATES);

export function isRunnable(state: TaskState): boolean {
  return RUNNABLE.has(state);
}
