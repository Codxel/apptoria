import { BRAIN_PATH_PATTERN, type GuardDecision, type ToolCall } from "@apptoria/core";
import type { ToolPolicy } from "./policies.js";

const ALLOW: GuardDecision = { decision: "allow" };
const LAYERS = new Set(["factory", "project"]);

function deny(ruleId: string, reason: string): GuardDecision {
  return { decision: "deny", ruleId, reason };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Splits `mcp__<server>__<tool>` at the first `__` after the prefix. */
export function parseMcpToolName(name: string): { server: string; tool: string } | undefined {
  if (!name.startsWith("mcp__")) return undefined;
  const rest = name.slice("mcp__".length);
  const cut = rest.indexOf("__");
  if (cut <= 0 || cut + 2 >= rest.length) return undefined;
  return { server: rest.slice(0, cut), tool: rest.slice(cut + 2) };
}

function shapeError(name: string, detail: string): GuardDecision {
  return deny("MCP3", `${name} input is invalid: ${detail}`);
}

function validBrainPath(path: string): boolean {
  return (
    BRAIN_PATH_PATTERN.test(path) &&
    !path.split("/").some((s) => s === "" || s === "." || s === "..")
  );
}

/** Input keys each brain tool knows; any other key must hold a primitive value. */
const BRAIN_TOOL_KEYS: Record<string, readonly string[]> = {
  brain_search: ["query", "tags", "layer", "limit"],
  brain_read: ["path", "layer"],
};

/** Rule MCP3: the input shape of the two brain tools. Other tool server tools pass. */
function checkBrainInput(name: string, tool: string, input: unknown): GuardDecision {
  const known = BRAIN_TOOL_KEYS[tool];
  if (known === undefined) return ALLOW;
  if (!isRecord(input)) return shapeError(name, "expected an object");
  for (const [key, value] of Object.entries(input)) {
    if (!known.includes(key) && typeof value === "object" && value !== null) {
      return shapeError(name, `unknown key ${key}`);
    }
  }
  if (input.layer !== undefined && !(typeof input.layer === "string" && LAYERS.has(input.layer))) {
    return shapeError(name, 'layer must be "factory" or "project"');
  }
  if (tool === "brain_search") {
    const query = input.query;
    if (typeof query !== "string" || query.length < 1 || query.length > 200) {
      return shapeError(name, "query must be a string of 1 to 200 characters");
    }
    const tags = input.tags;
    if (
      tags !== undefined &&
      !(Array.isArray(tags) && tags.length <= 8 && tags.every((t) => typeof t === "string"))
    ) {
      return shapeError(name, "tags must be a list of at most 8 strings");
    }
    if (input.limit !== undefined && typeof input.limit !== "number") {
      return shapeError(name, "limit must be a number");
    }
    return ALLOW;
  }
  const path = input.path;
  if (typeof path !== "string" || !validBrainPath(path)) {
    return shapeError(name, "path must be brain/<name>.md with no .. segment");
  }
  return ALLOW;
}

/**
 * Rules for tool server calls (`mcp__<server>__<tool>`), applied before the built-in rules.
 * MCP1: the full name is granted by the policy. MCP2: when the engine reports where the call
 * goes, it is an in-process (`sdk`) server with the same name. MCP3: brain tool input shape.
 */
export function evaluateMcpCall(policy: ToolPolicy, call: ToolCall): GuardDecision {
  const name = call.tool;
  const parsed = parseMcpToolName(name);
  if (parsed === undefined || !(policy.mcpTools ?? []).includes(name)) {
    return deny("MCP1", `The tool ${name} is not available to this agent`);
  }
  const provenance = call.mcpServer;
  if (provenance !== undefined) {
    if (!isRecord(provenance) || provenance.source !== "sdk") {
      return deny("MCP2", `The tool ${name} does not come from an in-process tool server`);
    }
    if (provenance.name !== parsed.server) {
      return deny("MCP2", `The tool ${name} was routed to the server ${String(provenance.name)}`);
    }
  }
  return checkBrainInput(name, parsed.tool, call.input);
}
