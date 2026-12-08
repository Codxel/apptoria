import path from "node:path";

export type PolicyKind =
  | "supervisor"
  | "builder"
  | "reviewer"
  | "approver"
  | "riskClassifier"
  | "brainWriter"
  | "none";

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

/**
 * Reviewer: read-only access to the worktree and, for the ui and ux reviewers, the one
 * screenshots folder of the round. No worktree field, so Write, Edit, and Bash are denied (B1,
 * B5). The run folder is not a read root, so builder transcripts stay unreachable (G3).
 */
export function reviewerPolicy(input: {
  worktree: string;
  screenshotsDir?: string;
  mcpTools?: readonly string[];
}): ToolPolicy {
  const roots = [
    input.worktree,
    ...(input.screenshotsDir !== undefined ? [input.screenshotsDir] : []),
  ];
  return Object.freeze({
    kind: "reviewer" as const,
    tools: ["Read", "Glob", "Grep"],
    readRoots: Object.freeze(roots.map((r) => path.resolve(r))),
    mcpTools: mcpList(input.mcpTools),
  });
}

/** Approver: no built-in tools and nothing to read; brain tools only. */
export function approverPolicy(input?: { mcpTools?: readonly string[] }): ToolPolicy {
  return Object.freeze({
    kind: "approver" as const,
    tools: [],
    readRoots: Object.freeze([]),
    mcpTools: mcpList(input?.mcpTools),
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

/**
 * Risk classifier (milestone 4 design 6.1): no built-in tools, no tool server tools, nothing to
 * read. Every call is denied, so the model can do nothing but answer.
 */
export function riskClassifierPolicy(): ToolPolicy {
  return Object.freeze({
    kind: "riskClassifier" as const,
    tools: [],
    readRoots: Object.freeze([]),
    mcpTools: Object.freeze([]),
  });
}

/** The two read-only brain tools, by their short names (`brain_search`, `brain_read`). */
const BRAIN_TOOL_SUFFIXES = ["__brain_search", "__brain_read"] as const;

/**
 * Brain writer (milestone 5 design 6.3 and 14): no built-in tools, nothing to read as files, and
 * of the tool server tools only the two brain tools. It writes nothing: code applies its entries.
 */
export function brainWriterPolicy(input?: { mcpTools?: readonly string[] }): ToolPolicy {
  const brainOnly = (input?.mcpTools ?? []).filter((name) =>
    BRAIN_TOOL_SUFFIXES.some((suffix) => name.endsWith(suffix)),
  );
  return Object.freeze({
    kind: "brainWriter" as const,
    tools: [],
    readRoots: Object.freeze([]),
    mcpTools: mcpList(brainOnly),
  });
}
