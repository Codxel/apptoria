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
  /** Full names (`mcp__<server>__<tool>`) of the tool server tools the agent may call (MCP1). */
  readonly mcpTools: readonly string[];
};

const MCP_NAME = /^mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_-]+$/;

function mcpList(mcpTools: readonly string[] | undefined): readonly string[] {
  const list = mcpTools ?? [];
  for (const name of list) {
    if (!MCP_NAME.test(name))
      throw new Error(`Invalid tool server tool name: ${JSON.stringify(name)}`);
  }
  return Object.freeze([...list]);
}

const PROGRAM_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** Product Supervisor: read-only access to the workspace and the factory brain (rules G1 to G4). */
export function supervisorPolicy(input: {
  readRoots: string[];
  mcpTools?: readonly string[];
}): ToolPolicy {
  return Object.freeze({
    kind: "supervisor" as const,
    tools: ["Read", "Glob", "Grep"],
    readRoots: Object.freeze(input.readRoots.map((r) => path.resolve(r))),
    mcpTools: mcpList(input.mcpTools),
  });
}

/**
 * Builder: read and write inside its worktree and run allowlisted commands (G1 to G4, B1 to B18).
 * `extraAllow` comes from the product's `brain/factory.json` `commands.allow`.
 */
export function builderPolicy(input: {
  worktree: string;
  extraAllow?: string[];
  mcpTools?: readonly string[];
}): ToolPolicy {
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
    mcpTools: mcpList(input.mcpTools),
  });
}

/** Normalizer: no tools at all. */
export function noToolsPolicy(input?: { mcpTools?: readonly string[] }): ToolPolicy {
  return Object.freeze({
    kind: "none" as const,
    tools: [],
    readRoots: Object.freeze([]),
    mcpTools: mcpList(input?.mcpTools),
  });
}
