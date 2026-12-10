import type {
  AgentToolServer,
  BrainSnapshot,
  SupervisorLightOutput,
  Task,
  ToolGuard,
} from "@apptoria/core";
import { SupervisorLightOutputSchema } from "@apptoria/core";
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
import {
  ASK_CONDITIONS,
  CLIENT_SAFE_RULE,
  historyJson,
  lastQuestionNumber,
  NOTHING_TO_CHANGE_RULE,
  PLAN_USER,
  planInstructionItems,
  SUPERVISOR_BRAIN_TOOLS,
  SUPERVISOR_ROLE,
  standardsBlock,
  taskJson,
} from "./prompt.js";
import type { AnalysisRound } from "./schema.js";

/**
 * Light mode instructions (milestone 8 item 18): the analysis and the plan of a small task in one
 * answer. No broad exploration of the repository: the project map says where things are.
 */
function lightInstructions(language: string): string {
  const analysis = [
    "This is a small task in a product that already has code. Return the analysis and the plan in one answer: analysis holds the points, plan holds the spec.",
    "Use the project map to find the files this task needs and open only those. Do not list folders or explore the whole repository.",
    "analysis: break the requirement into a few concrete points. Give each point exactly one source: user (the requester said it, in the task or in an answer; copy the quote verbatim and set answerTo to the question id when it comes from an answer), brain (an entry of the brain resolves it; use the layer and the exact path, and open the entry before citing it), standard (a factory standard resolves it, by name), assumption (only for a question of an earlier round left unanswered; apply its suggestion), or question (nothing resolves it).",
    ASK_CONDITIONS,
    "A question goes to the requester, and the answers come back to you with this analysis. Ask only when the conditions above really hold. Each question needs at least one option, a suggestion, a free_text label, if_unanswered, why_it_matters, and internal_reason. Return the plan as well; it is replaced once the answers arrive.",
    "When earlier rounds are given, their answers bind: never ask again what was answered, and an answer's free_text and instruction win over the text of a selected option.",
    `${NOTHING_TO_CHANGE_RULE} With nothingToChange set, still return the smallest valid plan; it is not used.`,
    "Set impact and areas honestly, and areaEffect for every point: touches when the task creates or changes what the areas name; excludes when the point states that the task does not change those areas. Set contradictsBrain, with the exact path and an explanation, when the request conflicts with an accepted decision.",
    `In analysis, statement, resolution, summary, closingNote, nothingToChange, and every question field except internal_reason, point_ids, and no_work_options ${fill(CLIENT_SAFE_RULE, { language })} internalNote and internal_reason. Set proposeClosing to false.`,
  ];
  const plan = planInstructionItems(language).map((text) => `plan: ${text}`);
  return [
    "<instructions>",
    ...[...analysis, ...plan].map((text, i) => `${i + 1}. ${text}`),
    "</instructions>",
  ].join("\n");
}

/** Static text of the light user prompt; placeholders in braces. */
const LIGHT_USER = {
  intro:
    "Analyze this small task and write its plan in the same answer. Every criterion of the plan lists the analysis points it covers.",
  earlier:
    "This is analysis round {round}. The earlier rounds of this task, with their points, questions, and answers:",
  lastQuestion: "The last question id used is Q{last}. New questions start at Q{next}.",
  firstQuestion: "Number questions from Q1.",
  noMap: "There is no project map; open only the files the task names or clearly needs.",
  language: "Write the client-facing fields in {language}.",
};

export const LIGHT_PROMPT_VERSION = promptVersion(
  [
    SUPERVISOR_ROLE,
    standardsBlock(),
    RULES_BLOCK,
    lightInstructions("{language}"),
    JSON.stringify(LIGHT_USER),
    JSON.stringify(PLAN_USER),
    SUPERVISOR_BRAIN_TOOLS,
    PROJECT_MAP_RULE,
  ].join("\n"),
);

/**
 * Supervisor light mode (milestone 8 item 18): machine `supervisor`, step `plan`, mode `light`,
 * round 1, or a later round when the requester answered the questions of a light answer. One call
 * returns the analysis and the plan of a small task.
 */
export function lightCall(input: {
  task: Task;
  /** The analysis round; 1 unless the answers to light questions came back. */
  round?: number;
  /** The earlier rounds with their answers, oldest first. */
  history?: AnalysisRound[];
  projectMap?: string;
  brain: BrainSnapshot;
  cwd: string;
  factoryBrainDir: string;
  guard: ToolGuard;
  tools: string[];
  toolServers?: AgentToolServer[];
  validate: (output: SupervisorLightOutput) => Promise<string[]> | string[];
}): MachineCall<SupervisorLightOutput> {
  const language = LANGUAGE_NAMES[input.task.language];
  const tools = (input.toolServers ?? []).length > 0;
  const system = [
    SUPERVISOR_ROLE,
    tools
      ? `${renderBrainContext(input.brain, { tools: true })}\n${SUPERVISOR_BRAIN_TOOLS}`
      : renderBrainContext(input.brain),
    standardsBlock(),
    RULES_BLOCK,
    lightInstructions(language),
  ].join("\n\n");
  const map = projectMapBlock(input.projectMap);
  const round = input.round ?? 1;
  const earlier = (input.history ?? []).filter((r) => r.round < round);
  const last = lastQuestionNumber(earlier);
  const prompt = [
    LIGHT_USER.intro,
    jsonBlock("task", taskJson(input.task)),
    ...(map.length > 0 ? map : [LIGHT_USER.noMap]),
    ...(earlier.length > 0
      ? [
          `${fill(LIGHT_USER.earlier, { round: String(round) })}\n${jsonBlock("earlier_rounds", historyJson(earlier))}`,
        ]
      : []),
    last > 0
      ? fill(LIGHT_USER.lastQuestion, { last: String(last), next: String(last + 1) })
      : LIGHT_USER.firstQuestion,
    ...(input.task.previews.mode !== "off" ? [PLAN_USER.previews] : []),
    fill(LIGHT_USER.language, { language }),
  ].join("\n\n");
  return {
    machine: "supervisor",
    mode: "light",
    step: "plan",
    round,
    systemPrompt: { kind: "custom", text: system },
    prompt,
    promptVersion: LIGHT_PROMPT_VERSION,
    cwd: input.cwd,
    additionalDirectories: [input.factoryBrainDir],
    tools: input.tools,
    ...(input.toolServers !== undefined ? { toolServers: input.toolServers } : {}),
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.supervisorLight,
    schema: SupervisorLightOutputSchema,
    validate: input.validate,
  };
}
