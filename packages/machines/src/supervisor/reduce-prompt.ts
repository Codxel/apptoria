import type {
  AgentToolServer,
  BrainSnapshot,
  Spec,
  SupervisorReduceOutput,
  Task,
  ToolGuard,
} from "@apptoria/core";
import { SupervisorReduceOutputSchema } from "@apptoria/core";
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

const REDUCE_INSTRUCTIONS = [
  "The Operator stopped this task and asks to make its approved plan smaller. Reduce the plan as the Operator's words say, and no further.",
  "Increments already built and verified are frozen: return them first, exactly as given (same id, title, description, and criteria list), and keep the text of every criterion they list.",
  "For each increment not built: drop it, or keep it with fewer criteria, or keep it with criteria narrowed (a criterion text that asks for less). You may retitle it or rewrite its description to match the smaller work.",
  "Never add anything: no new increment, no new criterion, no criterion an increment did not list before, no new scope line, no new affected file, no new capture. Keep the plan's order.",
  "acceptanceCriteria: the criteria the kept increments list, and only those. scope: the scope lines that still apply, word for word. outOfScope: every out-of-scope line of the plan, plus a short line for each thing now left out.",
  'affectedFiles and captures: the whole lists, as in the plan, without the files and routes only the dropped work needed; note is "" when there is none. description is "" when the plan had none.',
  "Titles, descriptions, criterion texts, scope, and outOfScope are client-facing: write them in {language} as project decisions, and never mention the brain, file paths of the factory, decision numbers, model or machine names, or how the factory works. reason is internal: say what you dropped or shrunk and why.",
  "The factory checks these rules in code and refuses an answer that breaks one.",
];

const REDUCE_USER = {
  intro: "Reduce the approved plan of task {taskId} (plan version {planVersion}).",
  built: "Increments already built and verified ({count}); return them first and unchanged:",
  operator: "What the Operator wants left out:",
};

export const REDUCE_PROMPT_VERSION = promptVersion(
  [
    SUPERVISOR_ROLE,
    RULES_BLOCK,
    JSON.stringify(REDUCE_INSTRUCTIONS),
    JSON.stringify(REDUCE_USER),
    SUPERVISOR_BRAIN_TOOLS,
    PROJECT_MAP_RULE,
  ].join("\n"),
);

/**
 * Supervisor reduce mode (decision 0030): machine `supervisor`, step `plan`, mode `reduce`. One
 * bounded call for `apptoria resume T-NNNN --reduce-scope "<text>"`; the answer is checked by
 * `validateReduce` and retried once with the problems.
 */
export function reduceCall(input: {
  task: Task;
  spec: Spec;
  planVersion: number;
  builtCount: number;
  text: string;
  projectMap?: string;
  brain: BrainSnapshot;
  cwd: string;
  factoryBrainDir: string;
  guard: ToolGuard;
  tools: string[];
  toolServers?: AgentToolServer[];
  validate: (output: SupervisorReduceOutput) => Promise<string[]> | string[];
}): MachineCall<SupervisorReduceOutput> {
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
      ...REDUCE_INSTRUCTIONS.map((line, i) => `${i + 1}. ${fill(line, { language })}`),
      "</instructions>",
    ].join("\n"),
  ].join("\n\n");
  const { spec } = input;
  const built = spec.increments.slice(0, input.builtCount).map((i) => i.id);
  const prompt = [
    fill(REDUCE_USER.intro, { taskId: input.task.id, planVersion: String(input.planVersion) }),
    jsonBlock("plan", {
      goal: spec.goal,
      scope: spec.scope,
      outOfScope: spec.outOfScope,
      acceptanceCriteria: spec.acceptanceCriteria.map((c) => ({ id: c.id, text: c.text })),
      increments: spec.increments.map((i) => ({
        id: i.id,
        title: i.title,
        description: i.description ?? "",
        criteria: i.criteria,
      })),
      affectedFiles: spec.affectedFiles,
      captures: spec.captures,
    }),
    `${fill(REDUCE_USER.built, { count: String(built.length) })} ${built.length > 0 ? built.join(", ") : "none"}`,
    `${REDUCE_USER.operator}\n<operator_request>\n${input.text}\n</operator_request>`,
    ...projectMapBlock(input.projectMap),
  ].join("\n\n");
  return {
    machine: "supervisor",
    mode: "reduce",
    step: "plan",
    systemPrompt: { kind: "custom", text: system },
    prompt,
    promptVersion: REDUCE_PROMPT_VERSION,
    cwd: input.cwd,
    additionalDirectories: [input.factoryBrainDir],
    tools: input.tools,
    ...(input.toolServers !== undefined ? { toolServers: input.toolServers } : {}),
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.supervisorReduce,
    schema: SupervisorReduceOutputSchema,
    validate: input.validate,
  };
}
