import type {
  AgentToolServer,
  BrainSnapshot,
  Spec,
  SupervisorAnalyzeOutput,
  SupervisorPlanOutput,
  Task,
  ToolGuard,
} from "@apptoria/core";
import { MAX_CAPTURES_PER_ROUND } from "@apptoria/core";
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
  type AnalysisRound,
  SupervisorAnalyzeOutputSchema,
  SupervisorPlanOutputSchema,
} from "./schema.js";

/** Factory standards with their stable names, used as `standard` sources. */
export const FACTORY_STANDARDS: { name: string; text: string }[] = [
  { name: "secure-login", text: "Secure login: hashed passwords, safe sessions, rate limiting." },
  { name: "responsive-design", text: "Responsive design that works on phones and desktops." },
  { name: "server-side-validation", text: "All user input is validated on the server." },
  { name: "parameterized-queries", text: "Database queries are always parameterized." },
  { name: "basic-accessibility", text: "Basic accessibility: labels, contrast, keyboard use." },
  { name: "bilingual-es-en", text: "Apps are bilingual in Spanish and English by default." },
];

/** The Supervisor role block, shared by every Supervisor mode. */
export const SUPERVISOR_ROLE = [
  "You are the product supervisor for this product. You own its scope: you decide what gets built and why, and you resolve every open point with the best available source before anything is built.",
  "You are read-only. You may inspect the repository in the working directory and the brain with Read, Glob, and Grep. You never change files.",
].join("\n");

/** Added to the instructions when the Supervisor has the brain tool server. */
export const SUPERVISOR_BRAIN_TOOLS =
  "Besides Read, you can search the brain with brain_search and open entries with brain_read when a decision or rule may apply.";

function brainBlock(brain: BrainSnapshot, toolServers: AgentToolServer[] | undefined): string {
  const tools = (toolServers ?? []).length > 0;
  return tools
    ? `${renderBrainContext(brain, { tools: true })}\n${SUPERVISOR_BRAIN_TOOLS}`
    : renderBrainContext(brain);
}

export function standardsBlock(): string {
  return [
    "<standards>",
    "Factory standards. Cite them by name in a standard source.",
    ...FACTORY_STANDARDS.map((s) => `- ${s.name}: ${s.text}`),
    "</standards>",
  ].join("\n");
}

export const CLIENT_SAFE_RULE =
  "are client-facing: write them in {language} (the task language) as project decisions, and never mention the brain, file paths, decision numbers, sources, model or machine names, or how the factory works. Internal remarks go only in";

export const ASK_CONDITIONS = [
  "Ask a question only if all three conditions hold:",
  "   a. The requester, the brain, and the factory standards do not resolve it. Before you write a question, search the brain for its subject. When an accepted decision of the product answers it, resolve the point with a brain source and do not ask.",
  "   b. The answer changes what gets built (data, screens, permissions, integrations, cost, or timeline).",
  "   c. Getting it wrong is expensive to fix later.",
  "   Do not ask what has an obvious standard answer, and do not ask about cosmetic details (exact colors, button copy) unless the requester raised them.",
].join("\n");

/**
 * When a task has nothing to build (repeat trial of milestone 8): the analysis says so and the
 * task closes without a plan, a build, or a review. Shared by the analyze and light modes.
 */
export const NOTHING_TO_CHANGE_RULE =
  'Nothing to change: when the product already does what the request asks (check it in the repository first), or an answer says that nothing more is wanted, set nothingToChange to a short reason for the requester and ask no questions; the task then closes without a build. Leave nothingToChange out whenever anything is to be built. When a question offers an option that means nothing is to be built (for example "Nothing more, it already works"), list its id in no_work_options; leave no_work_options out otherwise.';

export const ROUND_3_CLOSING_RULE =
  'This is round 3 or later. If anything is still open, set proposeClosing to true, write a closingNote, keep only the questions that still change what gets built, and make every if_unanswered an explicit assumption ("We will assume ...") so the requester can close in one step.';

function analyzeInstructions(round: number, language: string): string {
  const items = [
    "Break the requirement into concrete points (screens, data, roles, integrations, business rules, copy, deadlines, stack, quality). Inspect the repository before deciding anything about it.",
    [
      "Give each point exactly one source, in this priority order:",
      "   - user: the requester said it in the task or in an answer. Copy the quote verbatim; set answerTo to the question id when it comes from an answer.",
      "   - brain: an entry of the brain resolves it. Use the layer and the exact path from the brain index, and open the entry with Read before citing it.",
      "   - standard: a factory standard resolves it. Use its name from the standards list.",
      "   - assumption: only for a question asked in an earlier round and left unanswered; apply its suggestion and reference its questionId.",
      "   - question: nothing above resolves it. The point references a question in this output, its resolution may be empty, and that question lists the point in point_ids.",
    ].join("\n"),
    ASK_CONDITIONS,
    NOTHING_TO_CHANGE_RULE,
    "Each question: type single or multiple, at least one option, a suggestion using option ids (exactly one for single), a free_text label, if_unanswered, why_it_matters written for the requester, internal_reason describing what the factory knew and did not know, and no_work_options when an option means that nothing is to be built. Group questions by topic, highest impact first. New question ids continue from the last one used. Never repeat an answered question; if a free text answer is ambiguous, ask a new, narrower question. Free text wins over a selection when they conflict; an answer's instruction is the requester's own words and binds.",
    ...(round >= 3 ? [ROUND_3_CLOSING_RULE] : []),
    "Set impact (the cost of getting the point wrong) and areas honestly. Set areaEffect for every point: touches when the task creates or changes what the areas name; excludes when the point states that the task does not change those areas (for example: no users and no payments lists auth and payments with excludes). Set contradictsBrain, with the exact path and an explanation, when the request conflicts with an accepted decision.",
    `statement, resolution, summary, closingNote, nothingToChange, and every question field except internal_reason, point_ids, and no_work_options ${fill(CLIENT_SAFE_RULE, { language })} internalNote and internal_reason.`,
  ];
  return ["<instructions>", ...items.map((text, i) => `${i + 1}. ${text}`), "</instructions>"].join(
    "\n",
  );
}

export function taskJson(task: Task): Record<string, unknown> {
  return {
    id: task.id,
    kind: task.kind,
    title: task.title,
    description: task.description,
    language: task.language,
  };
}

/** The highest question number asked in the earlier rounds (Q3 gives 3), 0 when none. */
export function lastQuestionNumber(history: AnalysisRound[]): number {
  let max = 0;
  for (const r of history) {
    for (const q of r.output.questions) max = Math.max(max, Number(q.id.slice(1)));
  }
  return max;
}

/** The earlier rounds with their answers, as the Supervisor reads them. */
export function historyJson(history: AnalysisRound[]): unknown[] {
  return history.map((r) => {
    const answers = new Map((r.answers ?? []).map((a) => [a.id, a]));
    const unanswered = new Set(r.unanswered ?? []);
    return {
      round: r.round,
      summary: r.output.summary,
      points: r.output.points,
      questions: r.output.questions.map((q) => {
        const a = answers.get(q.id);
        return {
          ...q,
          answer: a
            ? {
                selection: a.selection,
                ...(a.free_text !== undefined ? { free_text: a.free_text } : {}),
                ...(a.instruction !== undefined ? { instruction: a.instruction } : {}),
              }
            : unanswered.has(q.id)
              ? ANALYZE_USER.unanswered
              : ANALYZE_USER.pending,
        };
      }),
    };
  });
}

/** Static text of the analyze user prompt; placeholders in braces. */
const ANALYZE_USER = {
  intro: "Analyze this task. This is analysis round {round}.",
  earlier: "Earlier rounds, with their points, questions, and answers:",
  noEarlier: "There are no earlier rounds.",
  lastQuestion: "The last question id used is Q{last}. New questions start at Q{next}.",
  firstQuestion: "No questions have been asked yet. Number questions from Q1.",
  feedback:
    "The requester or the operator sent these refinement comments or instructions. Take them into account; quote them as user sources when they decide a point:",
  language: "Write the client-facing fields in {language}.",
  unanswered: "left unanswered: apply if_unanswered as an assumption point",
  pending: "no answer yet",
};

/** Hash of every static piece of the analyze prompt, including the round 3 variant. */
export const ANALYZE_PROMPT_VERSION = promptVersion(
  [
    SUPERVISOR_ROLE,
    standardsBlock(),
    RULES_BLOCK,
    analyzeInstructions(3, "{language}"),
    JSON.stringify(ANALYZE_USER),
    SUPERVISOR_BRAIN_TOOLS,
    PROJECT_MAP_RULE,
  ].join("\n"),
);

export function analyzeCall(input: {
  task: Task;
  round: number;
  history: AnalysisRound[];
  pendingFeedback?: string;
  brain: BrainSnapshot;
  cwd: string;
  factoryBrainDir: string;
  guard: ToolGuard;
  tools: string[];
  /** The brain tool server. With it, the brain block points at the brain tools. */
  toolServers?: AgentToolServer[];
  validate: (output: SupervisorAnalyzeOutput) => Promise<string[]>;
  /** The project map of milestone 8 item 19. */
  projectMap?: string;
}): MachineCall<SupervisorAnalyzeOutput> {
  const language = LANGUAGE_NAMES[input.task.language];
  const system = [
    SUPERVISOR_ROLE,
    brainBlock(input.brain, input.toolServers),
    standardsBlock(),
    RULES_BLOCK,
    analyzeInstructions(input.round, language),
  ].join("\n\n");

  const earlier = input.history.filter((r) => r.round < input.round);
  const last = lastQuestionNumber(earlier);
  const prompt = [
    fill(ANALYZE_USER.intro, { round: String(input.round) }),
    jsonBlock("task", taskJson(input.task)),
    ...projectMapBlock(input.projectMap),
    earlier.length > 0
      ? `${ANALYZE_USER.earlier}\n${jsonBlock("earlier_rounds", historyJson(earlier))}`
      : ANALYZE_USER.noEarlier,
    last > 0
      ? fill(ANALYZE_USER.lastQuestion, { last: String(last), next: String(last + 1) })
      : ANALYZE_USER.firstQuestion,
    ...(input.pendingFeedback
      ? [`${ANALYZE_USER.feedback}\n<feedback>\n${input.pendingFeedback}\n</feedback>`]
      : []),
    fill(ANALYZE_USER.language, { language }),
  ].join("\n\n");

  return {
    machine: "supervisor",
    mode: "analyze",
    step: "analyze",
    round: input.round,
    systemPrompt: { kind: "custom", text: system },
    prompt,
    promptVersion: ANALYZE_PROMPT_VERSION,
    cwd: input.cwd,
    additionalDirectories: [input.factoryBrainDir],
    tools: input.tools,
    ...(input.toolServers !== undefined ? { toolServers: input.toolServers } : {}),
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.supervisorAnalyze,
    schema: SupervisorAnalyzeOutputSchema,
    validate: input.validate,
  };
}

export function planInstructions(language: string): string {
  return [
    "<instructions>",
    ...planInstructionItems(language).map((text, i) => `${i + 1}. ${text}`),
    "</instructions>",
  ].join("\n");
}

/** The numbered items of the plan instructions, shared with the light mode (milestone 8 item 18). */
export function planInstructionItems(language: string): string[] {
  return [
    "Write the spec from the analysis points and nothing else. Do not add scope the points do not support.",
    "Choose the stack with a client-safe reason: the existing codebase first, then the product brain, then the default web stack.",
    "Write verifiable acceptance criteria (ids AC1, AC2, ...), each with checkedBy and the pointIds it covers.",
    `List captures: the routes a reviewer must see on screen to judge this task, each with viewport (desktop, mobile, or both) and an optional note on what to look at. Use concrete paths only, such as /orders or /orders/42; a dynamic route needs a real id that the seed data has, or it is not listed. At most ${MAX_CAPTURES_PER_ROUND} images: both counts 2. Leave captures empty when the task changes nothing on screen.`,
    "A criterion checked by screenshot names its route, and that route must be in captures. A state that needs interaction (an open dialog, a sorted column, a filled form) cannot be captured: check it by test.",
    "Split the work into usable increments in build order (ids I1, I2, ...), each listing its criteria and a short description of what to build. Every criterion belongs to at least one increment. Small tasks get exactly one increment.",
    "List affectedFiles: every file you expect to create or change, as a path from the repository root with forward slashes. Name a folder (ending in /) only when this task creates several new files in it that you cannot name yet. Other tasks of this product wait for the files you list, so do not list files you only read, and do not list a parent folder to be safe.",
    "Declare sensitiveAreas (data_model, auth, payments) honestly: list only the areas the change touches, as an analysis point with areaEffect touches or an affected file shows. An area a point excludes is not sensitive for this task. Declare contradictsBrain with the exact path and an explanation for every conflict with an accepted decision.",
    `goal, stack, scope, outOfScope, criterion texts, and increment titles and descriptions ${fill(CLIENT_SAFE_RULE, { language })} your own reasoning, which is not part of the output.`,
    "Set language to the task language.",
  ];
}

/** Static text of the plan user prompt; placeholders in braces. */
export const PLAN_USER = {
  intro: "Write the spec for this task from its final analysis, which has no open questions.",
  earlier:
    "Earlier analysis rounds, for context only. An answer's free_text and instruction are the requester's own words: they bind, and win over the text of a selected option when they conflict.",
  language: "Write the client-facing fields in {language}.",
  /** Milestone 6 design 10.2: used when the task has previews on. */
  previews:
    "This task has previews: the requester tries the app after verified increments. The first increment includes a preview script, a banner that says the app is a preview, fictional sample data with a test user per role, and a PREVIEW.md that lists the test users.",
  /** Milestone 6 design 9.3: used when preview feedback updates a plan whose first increments are built. */
  built:
    "These increments are already built and verified. Return them first and unchanged: same id, title, and criteria list. Do not remove or reword an acceptance criterion they list. Add or change only the increments after them.",
};

export const PLAN_PROMPT_VERSION = promptVersion(
  [
    SUPERVISOR_ROLE,
    RULES_BLOCK,
    planInstructions("{language}"),
    JSON.stringify(PLAN_USER),
    SUPERVISOR_BRAIN_TOOLS,
    PROJECT_MAP_RULE,
  ].join("\n"),
);

export function planCall(input: {
  task: Task;
  analysis: SupervisorAnalyzeOutput;
  history: AnalysisRound[];
  brain: BrainSnapshot;
  cwd: string;
  factoryBrainDir: string;
  guard: ToolGuard;
  tools: string[];
  /** The brain tool server. With it, the brain block points at the brain tools. */
  toolServers?: AgentToolServer[];
  validate: (output: SupervisorPlanOutput) => Promise<string[]>;
  /**
   * The increments already built when preview feedback updates the plan (milestone 6 design 9.3),
   * with the acceptance criteria they list.
   */
  built?: { increments: Spec["increments"]; criteria: Spec["acceptanceCriteria"] };
  /** The project map of milestone 8 item 19. */
  projectMap?: string;
}): MachineCall<SupervisorPlanOutput> {
  const language = LANGUAGE_NAMES[input.task.language];
  const built = input.built && input.built.increments.length > 0 ? input.built : undefined;
  const system = [
    SUPERVISOR_ROLE,
    brainBlock(input.brain, input.toolServers),
    RULES_BLOCK,
    planInstructions(language),
  ].join("\n\n");
  const prompt = [
    PLAN_USER.intro,
    jsonBlock("task", taskJson(input.task)),
    jsonBlock("analysis", input.analysis),
    ...projectMapBlock(input.projectMap),
    ...(input.history.length > 0
      ? [`${PLAN_USER.earlier}\n${jsonBlock("earlier_rounds", historyJson(input.history))}`]
      : []),
    ...(input.task.previews.mode !== "off" ? [PLAN_USER.previews] : []),
    ...(built
      ? [
          `${PLAN_USER.built}\n${jsonBlock("built_increments", {
            increments: built.increments,
            acceptanceCriteria: built.criteria,
          })}`,
        ]
      : []),
    fill(PLAN_USER.language, { language }),
  ].join("\n\n");
  return {
    machine: "supervisor",
    mode: "plan",
    step: "plan",
    systemPrompt: { kind: "custom", text: system },
    prompt,
    promptVersion: PLAN_PROMPT_VERSION,
    cwd: input.cwd,
    additionalDirectories: [input.factoryBrainDir],
    tools: input.tools,
    ...(input.toolServers !== undefined ? { toolServers: input.toolServers } : {}),
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.supervisorPlan,
    schema: SupervisorPlanOutputSchema,
    validate: input.validate,
  };
}
