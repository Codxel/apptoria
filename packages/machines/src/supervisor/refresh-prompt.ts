import type {
  AgentToolServer,
  BrainSnapshot,
  Spec,
  SupervisorRefreshOutput,
  Task,
  ToolGuard,
} from "@apptoria/core";
import { MAX_CAPTURES_PER_ROUND, SupervisorRefreshOutputSchema } from "@apptoria/core";
import { renderBrainContext } from "../brain-context.js";
import {
  fill,
  jsonBlock,
  LANGUAGE_NAMES,
  PROJECT_MAP_RULE,
  RULES_BLOCK,
} from "../prompt-common.js";
import { promptVersion } from "../prompt-version.js";
import type { MachineCall } from "../run-machine.js";
import { WIRE_SCHEMAS } from "../wire-schemas.js";
import { SUPERVISOR_BRAIN_TOOLS, SUPERVISOR_ROLE } from "./prompt.js";

const REFRESH_INSTRUCTIONS = [
  "Other tasks merged into the default branch after this plan was written. The task branch now starts from the newer default branch. Update the plan so the builder and the reviewers work from the code as it is now.",
  "Inspect the repository in the working directory before you change anything: read the changed files that the plan names.",
  "You may change only: affectedFiles (return the whole list), captures (return the whole list), the description of an increment, and the route of an acceptance criterion.",
  "You may not change the goal, the scope, what is out of scope, the text or the check of a criterion, or the list of increments. Those are approved. A refresh that changes them is thrown away and the old plan is used.",
  "affectedFiles: every file you expect this task to create or change, as a path from the repository root with forward slashes. Drop a file that no longer exists or that another task already did the work in; add a file the work now has to touch.",
  `captures: concrete paths only, at most ${MAX_CAPTURES_PER_ROUND} images (both counts 2). A criterion checked by screenshot names a route that is in captures.`,
  "List in increments only the increments whose description changes, and in criterionRoutes only the criteria whose route changes. When nothing needs to change, return the current affectedFiles and captures and empty lists.",
  "Increment descriptions are client-facing: write them in {language} as project decisions, and never mention the brain, file paths of the factory, decision numbers, model or machine names, or how the factory works. reason is internal: one or two sentences on what you changed and why.",
];

/** Static text of the refresh user prompt; placeholders in braces. */
const REFRESH_USER = {
  intro:
    "Refresh the plan of task {taskId} (plan version {planVersion}) against the current default branch.",
  changed:
    "Files changed on the default branch since the plan was written ({count} in all; the list may be cut). Paths marked in_plan are paths the plan names:",
  merged: "Tasks merged in between:",
  map: PROJECT_MAP_RULE,
  noMap: "There is no project map; inspect the repository with Read, Glob, and Grep.",
};

export const REFRESH_PROMPT_VERSION = promptVersion(
  [
    SUPERVISOR_ROLE,
    RULES_BLOCK,
    JSON.stringify(REFRESH_INSTRUCTIONS),
    JSON.stringify(REFRESH_USER),
    SUPERVISOR_BRAIN_TOOLS,
  ].join("\n"),
);

/**
 * Supervisor refresh mode (milestone 8 item 12): machine `supervisor`, step `plan`, mode
 * `refresh`. One bounded call at build start when the default branch moved under the plan.
 * `projectMap` is the project map of item 19 when there is one.
 */
export function refreshCall(input: {
  task: Task;
  spec: Spec;
  planVersion: number;
  changedOnBase: { path: string; status: string; inPlan: boolean }[];
  changedOnBaseCount: number;
  mergedTasks: string[];
  projectMap?: string;
  brain: BrainSnapshot;
  cwd: string;
  factoryBrainDir: string;
  guard: ToolGuard;
  tools: string[];
  toolServers?: AgentToolServer[];
  validate: (output: SupervisorRefreshOutput) => Promise<string[]> | string[];
}): MachineCall<SupervisorRefreshOutput> {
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
      ...REFRESH_INSTRUCTIONS.map((line, i) => `${i + 1}. ${fill(line, { language })}`),
      "</instructions>",
    ].join("\n"),
  ].join("\n\n");
  const { spec } = input;
  const prompt = [
    fill(REFRESH_USER.intro, {
      taskId: input.task.id,
      planVersion: String(input.planVersion),
    }),
    jsonBlock("plan", {
      goal: spec.goal,
      scope: spec.scope,
      outOfScope: spec.outOfScope,
      acceptanceCriteria: spec.acceptanceCriteria,
      increments: spec.increments,
      affectedFiles: spec.affectedFiles,
      captures: spec.captures,
    }),
    `${fill(REFRESH_USER.changed, { count: String(input.changedOnBaseCount) })}\n${jsonBlock(
      "changed_on_default_branch",
      input.changedOnBase.map((f) => ({
        path: f.path,
        status: f.status,
        ...(f.inPlan ? { in_plan: true } : {}),
      })),
    )}`,
    ...(input.mergedTasks.length > 0
      ? [`${REFRESH_USER.merged} ${input.mergedTasks.join(", ")}`]
      : []),
    input.projectMap !== undefined
      ? `${REFRESH_USER.map}\n<project_map>\n${input.projectMap}\n</project_map>`
      : REFRESH_USER.noMap,
  ].join("\n\n");
  return {
    machine: "supervisor",
    mode: "refresh",
    step: "plan",
    systemPrompt: { kind: "custom", text: system },
    prompt,
    promptVersion: REFRESH_PROMPT_VERSION,
    cwd: input.cwd,
    additionalDirectories: [input.factoryBrainDir],
    tools: input.tools,
    ...(input.toolServers !== undefined ? { toolServers: input.toolServers } : {}),
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.supervisorRefresh,
    schema: SupervisorRefreshOutputSchema,
    validate: input.validate,
  };
}
