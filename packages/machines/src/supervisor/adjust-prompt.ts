import type {
  AgentToolServer,
  BrainSnapshot,
  Spec,
  SupervisorAdjustOutput,
  Task,
  ToolGuard,
} from "@apptoria/core";
import {
  MAX_ADJUST_NEW_INCREMENTS,
  MAX_CAPTURES_PER_ROUND,
  SupervisorAdjustOutputSchema,
} from "@apptoria/core";
import { renderBrainContext } from "../brain-context.js";
import {
  fill,
  jsonBlock,
  LANGUAGE_NAMES,
  PROJECT_MAP_RULE,
  projectMapBlock,
  RULES_BLOCK,
} from "../prompt-common.js";
import { promptVersion } from "../prompt-version.js";
import type { MachineCall } from "../run-machine.js";
import { WIRE_SCHEMAS } from "../wire-schemas.js";
import { SUPERVISOR_BRAIN_TOOLS, SUPERVISOR_ROLE } from "./prompt.js";

const ADJUST_INSTRUCTIONS = [
  "The requester tried a preview of this task and sent the comments below. Adjust the approved plan so the next increments answer them, with as small a change as works.",
  `You may add at most ${MAX_ADJUST_NEW_INCREMENTS} new increments after the last one (ids continue the numbering), each with the new acceptance criteria it lists in newCriteria (ids continue the numbering too). You may edit the title, description, and criteria list of increments that are not built yet.`,
  "You may not change an increment that is built, a criterion a built increment lists, the goal, the stack, the scope, or what is out of scope.",
  "When the comments need more than that (a new area, a change of scope, a change of something already built, or more increments), set needsFullReplan to true, explain why in reason, and leave the lists empty except affectedFiles and captures, which you return as they are.",
  "affectedFiles: the whole list, as paths from the repository root with forward slashes. Add the files the new work touches.",
  `captures: the whole list, concrete paths only, at most ${MAX_CAPTURES_PER_ROUND} images (both counts 2); note is "" when there is none. A screenshot criterion names a route that is in captures; route is "" for other criteria.`,
  "Titles, descriptions, and criterion texts are client-facing: write them in {language} as project decisions, and never mention the brain, file paths of the factory, decision numbers, model or machine names, or how the factory works. reason is internal.",
];

const ADJUST_USER = {
  intro: "Adjust the plan of task {taskId} (plan version {planVersion}) for preview feedback.",
  built: "Increments already built and verified ({count}); keep them as they are:",
  feedback: "The comments on the preview:",
};

export const ADJUST_PROMPT_VERSION = promptVersion(
  [
    SUPERVISOR_ROLE,
    RULES_BLOCK,
    JSON.stringify(ADJUST_INSTRUCTIONS),
    JSON.stringify(ADJUST_USER),
    SUPERVISOR_BRAIN_TOOLS,
    PROJECT_MAP_RULE,
  ].join("\n"),
);

/**
 * Supervisor adjust mode (milestone 8 item 20): machine `supervisor`, step `plan`, mode `adjust`.
 * One bounded call when preview feedback arrives; the full plan step runs only when the answer
 * asks for it or fails the checks twice.
 */
export function adjustCall(input: {
  task: Task;
  spec: Spec;
  planVersion: number;
  builtCount: number;
  feedback: string;
  projectMap?: string;
  brain: BrainSnapshot;
  cwd: string;
  factoryBrainDir: string;
  guard: ToolGuard;
  tools: string[];
  toolServers?: AgentToolServer[];
  validate: (output: SupervisorAdjustOutput) => Promise<string[]> | string[];
}): MachineCall<SupervisorAdjustOutput> {
  const language = LANGUAGE_NAMES[input.task.language];
  const tools = (input.toolServers ?? []).length > 0;
  const system = [
    SUPERVISOR_ROLE,
    tools
      ? `${renderBrainContext(input.brain, { tools: true })}\n${SUPERVISOR_BRAIN_TOOLS}`
      : renderBrainContext(input.brain),
    RULES_BLOCK,
    [
      "<instructions>",
      ...ADJUST_INSTRUCTIONS.map((line, i) => `${i + 1}. ${fill(line, { language })}`),
      "</instructions>",
    ].join("\n"),
  ].join("\n\n");
  const { spec } = input;
  const built = spec.increments.slice(0, input.builtCount).map((i) => i.id);
  const prompt = [
    fill(ADJUST_USER.intro, { taskId: input.task.id, planVersion: String(input.planVersion) }),
    jsonBlock("plan", {
      goal: spec.goal,
      scope: spec.scope,
      outOfScope: spec.outOfScope,
      acceptanceCriteria: spec.acceptanceCriteria,
      increments: spec.increments,
      affectedFiles: spec.affectedFiles,
      captures: spec.captures,
    }),
    `${fill(ADJUST_USER.built, { count: String(built.length) })} ${built.length > 0 ? built.join(", ") : "none"}`,
    `${ADJUST_USER.feedback}\n<feedback>\n${input.feedback}\n</feedback>`,
    ...projectMapBlock(input.projectMap),
  ].join("\n\n");
  return {
    machine: "supervisor",
    mode: "adjust",
    step: "plan",
    systemPrompt: { kind: "custom", text: system },
    prompt,
    promptVersion: ADJUST_PROMPT_VERSION,
    cwd: input.cwd,
    additionalDirectories: [input.factoryBrainDir],
    tools: input.tools,
    ...(input.toolServers !== undefined ? { toolServers: input.toolServers } : {}),
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.supervisorAdjust,
    schema: SupervisorAdjustOutputSchema,
    validate: input.validate,
  };
}
