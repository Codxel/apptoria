import path from "node:path";
import type { GuardDecision, ToolCall, ToolGuard } from "@apptoria/core";
import { evaluateBash } from "./bash-rules.js";
import { evaluateMcpCall } from "./mcp-rules.js";
import { canonicalRoot, isInside, relativeSegments, resolvePath } from "./paths.js";
import type { ToolPolicy } from "./policies.js";
import { isSecretGlob, isSecretPath, isSecretSearchGlob, splitSegments } from "./secrets.js";

const ALLOW: GuardDecision = { decision: "allow" };

function deny(ruleId: string, reason: string): GuardDecision {
  return { decision: "deny", ruleId, reason };
}

type Input = Record<string, unknown>;

function isRecord(value: unknown): value is Input {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A required non-empty string field, or null when missing or of the wrong type. */
function requiredString(input: Input, key: string): string | null {
  const value = input[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** An optional non-empty string: undefined when absent, null when present but invalid. */
function optionalString(input: Input, key: string): string | undefined | null {
  const value = input[key];
  if (value === undefined) return undefined;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function shapeError(tool: string, detail: string): GuardDecision {
  return deny("G4", `${tool} input is invalid: ${detail}`);
}

/** Finds the canonical read root that contains `abs`, if any. */
function containingRoot(roots: string[], abs: string): string | null {
  return roots.find((root) => isInside(root, abs)) ?? null;
}

/** Rules G2 and G3 for a path that is read (Read, Glob, Grep). */
function checkReadPath(policy: ToolPolicy, raw: string, cwd: string): GuardDecision {
  if (isSecretPath(raw)) return deny("G2", `${raw} is a secret file`);
  const roots = policy.readRoots.map(canonicalRoot);
  const abs = resolvePath(raw, cwd);
  const root = abs === null ? null : containingRoot(roots, abs);
  if (abs === null || root === null) return deny("G3", `${raw} is outside the readable folders`);
  if (isSecretPath(relativeSegments(root, abs).join("/"))) {
    return deny("G2", `${raw} resolves to a secret file`);
  }
  return ALLOW;
}

/**
 * Whether a brace list could leave the search folder: an alternative that is `..` or starts with
 * a root, a drive, or `~` (`{src,..}/x`, `{/etc,src}/*`). Milestone 8 item 33 allows brace lists,
 * so they are checked here.
 */
function braceEscapes(pattern: string): boolean {
  if (!pattern.includes("{")) return false;
  if (pattern.split(/[\\/{},]+/).some((part) => part === "..")) return true;
  return /[{,]\s*(?:[\\/~]|[A-Za-z]:)/.test(pattern);
}

/**
 * Rules G2, G3 for a glob pattern (Glob `pattern`, Grep `glob`). The Glob tool lists names only,
 * so its pattern may hold general globs such as `*.json` or brace lists (milestone 8 item 33);
 * the Grep tool returns file contents, so its `glob` keeps the strict secret check.
 */
function checkGlobPattern(
  policy: ToolPolicy,
  pattern: string,
  cwd: string,
  kind: "names" | "contents",
): GuardDecision {
  if (splitSegments(pattern).some((s) => s === "..") || braceEscapes(pattern)) {
    return deny("G3", `${pattern} climbs out of the search folder`);
  }
  const secret = kind === "names" ? isSecretSearchGlob(pattern) : isSecretGlob(pattern);
  if (secret) return deny("G2", `${pattern} may match secret files`);
  const absolute = path.isAbsolute(pattern) || /^[\\/]/.test(pattern) || /^[A-Za-z]:/.test(pattern);
  if (absolute) {
    const firstGlob = pattern.search(/[*?[\]{}]/);
    const cut =
      firstGlob === -1
        ? pattern.length
        : Math.max(pattern.lastIndexOf("/", firstGlob), pattern.lastIndexOf("\\", firstGlob)) + 1;
    const prefix = pattern.slice(0, cut) || path.parse(pattern).root || "/";
    const roots = policy.readRoots.map(canonicalRoot);
    const abs = resolvePath(prefix, cwd);
    if (abs === null || containingRoot(roots, abs) === null) {
      return deny("G3", `${pattern} is outside the readable folders`);
    }
  }
  return ALLOW;
}

/** Rules G2, B1, B2, B3 for a path that is written (Write, Edit, NotebookEdit). */
function checkWritePath(policy: ToolPolicy, raw: string, cwd: string): GuardDecision {
  if (isSecretPath(raw)) return deny("G2", `${raw} is a secret file`);
  if (policy.worktree === undefined) return deny("B1", "This agent may not write files");
  const worktree = canonicalRoot(policy.worktree);
  const abs = resolvePath(raw, cwd);
  if (abs === null || !isInside(worktree, abs)) {
    return deny("B1", `${raw} is outside the worktree`);
  }
  const segments = relativeSegments(worktree, abs);
  if (segments.some((s) => s.toLowerCase() === ".git")) {
    return deny("B2", `${raw} is under .git/`);
  }
  if (segments[0]?.toLowerCase() === "brain") {
    return deny("B3", `${raw} is under brain/, which only the brain writer may change`);
  }
  if (isSecretPath(segments.join("/"))) return deny("G2", `${raw} resolves to a secret file`);
  return ALLOW;
}

function evaluate(policy: ToolPolicy, call: ToolCall): GuardDecision {
  if (!isRecord(call) || typeof call.tool !== "string" || call.tool.length === 0) {
    return deny("G4", "The tool call is malformed");
  }
  const tool = call.tool;
  if (tool.startsWith("mcp__")) return evaluateMcpCall(policy, call);
  if (!policy.tools.includes(tool)) {
    return deny("G1", `The tool ${tool} is not available to this agent`);
  }
  const input = call.input;
  if (!isRecord(input)) return shapeError(tool, "expected an object");
  const cwd =
    typeof call.cwd === "string" && call.cwd.length > 0
      ? call.cwd
      : (policy.worktree ?? policy.readRoots[0] ?? process.cwd());

  switch (tool) {
    case "Read": {
      const filePath = requiredString(input, "file_path");
      if (filePath === null) return shapeError(tool, "file_path is required");
      return checkReadPath(policy, filePath, cwd);
    }
    case "Write":
    case "Edit": {
      const filePath = requiredString(input, "file_path");
      if (filePath === null) return shapeError(tool, "file_path is required");
      const textFields = tool === "Write" ? ["content"] : ["old_string", "new_string"];
      for (const key of textFields) {
        if (typeof input[key] !== "string") return shapeError(tool, `${key} must be a string`);
      }
      return checkWritePath(policy, filePath, cwd);
    }
    case "NotebookEdit": {
      const notebookPath = requiredString(input, "notebook_path");
      if (notebookPath === null) return shapeError(tool, "notebook_path is required");
      return checkWritePath(policy, notebookPath, cwd);
    }
    case "Glob":
    case "Grep": {
      const pattern = requiredString(input, "pattern");
      if (pattern === null) return shapeError(tool, "pattern is required");
      const searchPath = optionalString(input, "path");
      if (searchPath === null) return shapeError(tool, "path must be a non-empty string");
      const glob = tool === "Grep" ? optionalString(input, "glob") : undefined;
      if (glob === null) return shapeError(tool, "glob must be a non-empty string");
      const pathDecision = checkReadPath(policy, searchPath ?? cwd, cwd);
      if (pathDecision.decision === "deny") return pathDecision;
      const globPattern = tool === "Glob" ? pattern : glob;
      if (globPattern !== undefined) {
        return checkGlobPattern(
          policy,
          globPattern,
          searchPath ?? cwd,
          tool === "Glob" ? "names" : "contents",
        );
      }
      return ALLOW;
    }
    case "Bash": {
      const command = requiredString(input, "command");
      if (command === null) return shapeError(tool, "command is required");
      if (policy.worktree === undefined) return deny("B5", "This agent may not run commands");
      return evaluateBash(command, {
        worktree: policy.worktree,
        cwd,
        extraAllow: policy.extraAllow ?? [],
      });
    }
    default:
      return deny("G1", `There are no rules for the tool ${tool}`);
  }
}

/**
 * Decides whether a tool call is allowed. Deny by default: only calls that a rule explicitly
 * allows pass, and any error inside the evaluator denies with rule id `internal_error`.
 */
export function evaluateToolCall(policy: ToolPolicy, call: ToolCall): GuardDecision {
  try {
    return evaluate(policy, call);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return deny("internal_error", `The tool guard failed: ${message}`);
  }
}

/** A `ToolGuard` for an agent run. */
export function guardFor(policy: ToolPolicy): ToolGuard {
  return (call) => evaluateToolCall(policy, call);
}
