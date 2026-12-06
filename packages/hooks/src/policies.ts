import path from "node:path";

export type PolicyKind = "supervisor" | "builder" | "none";

/** What one agent run may do. Pure data: `evaluateToolCall` applies it. */
export type ToolPolicy = {
  readonly kind: PolicyKind;
  /** The built-in tools the agent run gets. Any other tool is denied (G1). */
  readonly tools: string[];
  /** Absolute directories Read, Glob, and Grep may look into (G3). */
  readonly readRoots: readonly string[];
  /** The only directory Write, Edit, and Bash may change (builder only). */
  readonly worktree?: string;
  /** Programs added to the Bash allowlist (builder only). */
  readonly extraAllow?: readonly string[];
};

const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** Product Supervisor: read-only access to the workspace and the factory brain (rules G1 to G4). */
export function supervisorPolicy(input: { readRoots: string[] }): ToolPolicy {
  return Object.freeze({
    kind: "supervisor" as const,
    tools: ["Read", "Glob", "Grep"],
    readRoots: Object.freeze(input.readRoots.map((r) => path.resolve(r))),
  });
}

/**
 * Builder: read and write inside its worktree and run allowlisted commands (G1 to G4, B1 to B18).
 * `extraAllow` comes from the product's `brain/factory.json` `commands.allow`.
 */
export function builderPolicy(input: { worktree: string; extraAllow?: string[] }): ToolPolicy {
  const worktree = path.resolve(input.worktree);
  const extraAllow = input.extraAllow ?? [];
  for (const program of extraAllow) {
    if (!PROGRAM_NAME.test(program)) {
      throw new Error(`Invalid program name in commands.allow: ${JSON.stringify(program)}`);
    }
  }
  return Object.freeze({
    kind: "builder" as const,
    tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
    readRoots: Object.freeze([worktree]),
    worktree,
    extraAllow: Object.freeze([...extraAllow]),
  });
}

/** Normalizer: no tools at all. */
export function noToolsPolicy(): ToolPolicy {
  return Object.freeze({
    kind: "none" as const,
    tools: [],
    readRoots: Object.freeze([]),
  });
}
