import type {
  AgentToolServer,
  BrainSnapshot,
  Finding,
  ReviewerKind,
  ScopeRulingOutput,
  Spec,
  Task,
  ToolGuard,
} from "@apptoria/core";
import { renderBrainContext } from "../brain-context.js";
import { fill, jsonBlock, RULES_BLOCK } from "../prompt-common.js";
import { promptVersion } from "../prompt-version.js";
import type { MachineCall } from "../run-machine.js";
import { WIRE_SCHEMAS } from "../wire-schemas.js";
import { SUPERVISOR_ROLE } from "./prompt.js";
import { ScopeRulingOutputSchema } from "./scope-schema.js";
import { validateScopeRuling } from "./validate.js";

const SCOPE_INSTRUCTIONS = [
  "Reviewers flagged the findings below as possibly outside the approved spec. For each, decide in_scope (the approved spec, its acceptance criteria, or a brain rule already requires it) or out_of_scope (new work).",
  "Return exactly one ruling per flagged finding, with a reason.",
  "For out_of_scope, write a backlog note (title and description) a future task could start from.",
  "You cannot change the spec here.",
];

/** Static text of the scope user prompt; placeholders in braces. */
const SCOPE_USER = {
  intro: "Rule on the scope of the flagged findings of task {taskId}, review round {round}.",
};

export const SCOPE_PROMPT_VERSION = promptVersion(
  [
    SUPERVISOR_ROLE,
    RULES_BLOCK,
    JSON.stringify(SCOPE_INSTRUCTIONS),
    JSON.stringify(SCOPE_USER),
  ].join("\n"),
);

/** A finding a reviewer flagged with `scopeChange`, with the reviewer that reported it. */
export type FlaggedFinding = Finding & { reviewer: ReviewerKind };

/** Supervisor scope mode (design 7.5): machine `supervisor`, mode and step `scope`. */
export function scopeCall(input: {
  task: Task;
  spec: Spec;
  round: number;
  flagged: FlaggedFinding[];
  brain: BrainSnapshot;
  cwd: string;
  factoryBrainDir: string;
  guard: ToolGuard;
  tools: string[];
  toolServers: AgentToolServer[];
}): MachineCall<ScopeRulingOutput> {
  const system = [
    SUPERVISOR_ROLE,
    renderBrainContext(input.brain, { tools: true }),
    RULES_BLOCK,
    ["<instructions>", ...SCOPE_INSTRUCTIONS.map((line) => `- ${line}`), "</instructions>"].join(
      "\n",
    ),
  ].join("\n\n");
  const prompt = [
    fill(SCOPE_USER.intro, { taskId: input.task.id, round: String(input.round) }),
    jsonBlock("spec", {
      goal: input.spec.goal,
      scope: input.spec.scope,
      outOfScope: input.spec.outOfScope,
      acceptanceCriteria: input.spec.acceptanceCriteria,
    }),
    jsonBlock(
      "flagged_findings",
      input.flagged.map((f) => ({
        id: f.id,
        reviewer: f.reviewer,
        severity: f.severity,
        title: f.title,
        detail: f.detail,
        ...(f.file !== undefined ? { file: f.file } : {}),
        ...(f.line !== undefined ? { line: f.line } : {}),
      })),
    ),
  ].join("\n\n");
  const flaggedIds = input.flagged.map((f) => f.id);
  return {
    machine: "supervisor",
    mode: "scope",
    step: "scope",
    round: input.round,
    systemPrompt: { kind: "custom", text: system },
    prompt,
    promptVersion: SCOPE_PROMPT_VERSION,
    cwd: input.cwd,
    additionalDirectories: [input.factoryBrainDir],
    tools: input.tools,
    toolServers: input.toolServers,
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.supervisorScope,
    schema: ScopeRulingOutputSchema,
    validate: (output) => validateScopeRuling(output, flaggedIds),
  };
}
