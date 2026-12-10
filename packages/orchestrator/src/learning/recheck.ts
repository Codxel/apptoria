import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FailureRecord } from "@apptoria/core";
import { builderPolicy, evaluateToolCall } from "@apptoria/hooks";

/**
 * Milestone 8 item 34: a tool refusal that the current tool rules allow is a factory defect
 * (`refusal_now_allowed`). The refused call is kept in the failure record, scrubbed, and checked
 * again when the record is read, so a rule loosened later (item 33) reclassifies old refusals.
 */

/** Tools whose refusals can be checked again: the builder's search and shell tools. */
const RECHECKED_TOOLS = new Set(["Bash", "Glob", "Grep"]);
/** Where the worktree was. */
export const WORKTREE_TOKEN = "<worktree>";
/** What every other absolute path becomes: still outside any worktree when checked again. */
export const OUTSIDE_PATH = "/outside";
const MAX_CALL_CHARS = 2000;

/** An absolute path at the start of a value or after a space, a quote, `=`, or `(`. */
const ABSOLUTE = /(?<=^|[\s"'=(])(?:[A-Za-z]:[\\/]|\/)[^\s"'`<>|;,()]*/g;

/**
 * The refused call as the record keeps it: JSON of the input with the worktree replaced by
 * `<worktree>`, every other absolute path by `/outside`, and secret values by `***`. Undefined
 * for tools that are not checked again, for an input that is not an object, or for JSON over
 * 2,000 characters.
 */
export function scrubRefusedCall(
  tool: string,
  input: unknown,
  options: { worktree?: string; secrets?: readonly string[] },
): { tool: string; input: string } | undefined {
  if (!RECHECKED_TOOLS.has(tool)) return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const scrub = (text: string): string => {
    let out = text;
    for (const secret of [...(options.secrets ?? [])]
      .filter((s) => s.length >= 4)
      .sort((a, b) => b.length - a.length)) {
      out = out.split(secret).join("***");
    }
    const worktree = options.worktree;
    if (worktree) {
      for (const form of new Set([worktree, worktree.replaceAll("\\", "/")])) {
        out = out.split(form).join(WORKTREE_TOKEN);
      }
    }
    return out.replace(ABSOLUTE, OUTSIDE_PATH);
  };
  const scrubbed = Object.fromEntries(
    Object.entries(input as Record<string, unknown>).map(([key, value]) => [
      key,
      typeof value === "string" ? scrub(value) : value,
    ]),
  );
  const json = JSON.stringify(scrubbed);
  return json.length <= MAX_CALL_CHARS ? { tool, input: json } : undefined;
}

let recheckRoot: string | undefined;

/** An empty folder that stands for the worktree when a call is checked again. */
function placeholderWorktree(): string {
  if (recheckRoot === undefined) {
    recheckRoot = path.join(tmpdir(), "apptoria-recheck", "worktree");
    mkdirSync(recheckRoot, { recursive: true });
  }
  return recheckRoot;
}

/**
 * Whether the current builder rules allow the refused call kept in the record. False for a
 * record without a kept call, or for a call the rules still refuse.
 */
export function refusalAllowedNow(record: Pick<FailureRecord, "kind" | "call">): boolean {
  if (record.kind !== "tool_denied" || record.call === undefined) return false;
  let input: unknown;
  try {
    input = JSON.parse(record.call.input);
  } catch {
    return false;
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const worktree = placeholderWorktree();
  const restored = Object.fromEntries(
    Object.entries(input as Record<string, unknown>).map(([key, value]) => [
      key,
      typeof value === "string" ? value.split(WORKTREE_TOKEN).join(worktree) : value,
    ]),
  );
  const decision = evaluateToolCall(builderPolicy({ worktree }), {
    tool: record.call.tool,
    input: restored,
    cwd: worktree,
  });
  return decision.decision === "allow";
}

/**
 * The record with its code for classification on read: `refusal_now_allowed` when the current
 * rules allow its kept call, otherwise unchanged.
 */
export function withRecheckedCode<R extends Pick<FailureRecord, "kind" | "call" | "code">>(
  record: R,
): R {
  if (record.code !== undefined || !refusalAllowedNow(record)) return record;
  return { ...record, code: "refusal_now_allowed" };
}
