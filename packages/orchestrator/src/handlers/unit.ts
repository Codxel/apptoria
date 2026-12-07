import type { RunState, Spec } from "@apptoria/core";

type Increment = Spec["increments"][number];

/**
 * What the building and verifying states work on (milestone 2 design 8.2): one increment of the
 * spec, or the fix round `R<n>` that answers the verdict of review round n. Folders are
 * `02-build/<id>-a<attempt>` and `03-verify/<id>-a<attempt>` for both kinds.
 */
export type BuildUnit =
  | { kind: "increment"; id: string; index: number; increment: Increment }
  | { kind: "fix"; id: `R${number}`; round: number };

/** The id of the fix unit for verdict round `round`. */
export function fixUnitId(round: number): `R${number}` {
  return `R${round}`;
}

/** The current unit: a fix unit while `fixRound` is set, else the increment at `incrementIndex`. */
export function currentUnit(
  spec: Spec,
  state: Pick<RunState, "incrementIndex" | "fixRound">,
): BuildUnit {
  if (state.fixRound !== undefined) {
    return { kind: "fix", id: fixUnitId(state.fixRound), round: state.fixRound };
  }
  const increment = spec.increments[state.incrementIndex];
  if (!increment) {
    throw new Error(
      `Increment index ${state.incrementIndex} is out of range (${spec.increments.length} increments)`,
    );
  }
  return { kind: "increment", id: increment.id, index: state.incrementIndex, increment };
}
