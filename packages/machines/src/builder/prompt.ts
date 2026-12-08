import type {
  AgentToolServer,
  BrainSnapshot,
  BuilderOutput,
  ReviewerKind,
  Severity,
  Spec,
  Task,
  ToolGuard,
} from "@apptoria/core";
import { renderBrainContext } from "../brain-context.js";
import { fill, jsonBlock, RULES_BLOCK } from "../prompt-common.js";
import { promptVersion } from "../prompt-version.js";
import type { MachineCall } from "../run-machine.js";
import { WIRE_SCHEMAS } from "../wire-schemas.js";
import { BuilderOutputSchema } from "./schema.js";

/** One review finding the builder must fix, joined with the approver's instruction. */
export type FindingFixItem = {
  findingId: string;
  reviewer: ReviewerKind;
  severity: Severity;
  title: string;
  detail: string;
  file?: string;
  line?: number;
  suggestedFix?: string;
  instruction: string;
};

/** One paragraph of an Operator change request (`apptoria reject --comments`): no finding. */
export type OperatorFixItem = { source: "operator"; instruction: string };

/** One item of a fix round. */
export type FixItem = FindingFixItem | OperatorFixItem;

/** What one builder run works on: an increment of the spec or a fix round after review. */
export type BuilderUnit =
  | { kind: "increment"; index: number }
  | { kind: "fix"; round: number; changes: FixItem[] };

const APPEND = {
  conventions:
    "Follow the brain conventions above (language, code style, testing, commits) in everything you write.",
  role: "You implement one increment of an approved spec in this worktree. Do not change scope. If the spec cannot be implemented as written, stop and return status needs_clarification with your questions in scopeQuestions.",
  tdd: "TDD: for each acceptance criterion of this increment, write a failing test first, make it pass with minimal code, then refactor.",
  commit:
    "Commit your work on the current branch before you finish, using Conventional Commits that include the task id, for example `feat({taskId}): add order list`. Leave the working tree clean: nothing uncommitted.",
  never:
    "Never push, merge, rebase, switch or create branches, or touch the default branch. Never touch brain/, read secret files (.env, credentials, keys), or use the network beyond the package manager. These are blocked by the factory and repeated attempts stop the task.",
  shell:
    'The factory checks every shell command before it runs. Keep each command plain: no here-documents or here-strings, no variable expansion such as $VAR or $PIPESTATUS, no command substitution, and no brace expansion. Write commit messages with `git commit -m "<subject>"` (add another -m for a body). Create and edit files with the Write and Edit tools, not shell redirection. A refused command costs a turn, so do not retry it in another form.',
  commands:
    "The factory will run these exact commands after you finish. Run them yourself first and make them pass:",
  output:
    "Report the result in the output schema: status, a summary, the tests you added, which tests cover each criterion of this increment, and any scope questions.",
  brainTools:
    "Search the brain with brain_search and open entries with brain_read when a decision or rule may apply.",
};

/** Role lines of a fix unit; they replace the increment role, TDD, and output lines. */
const FIX_APPEND = {
  role: "You fix review findings of an approved spec in this worktree. Every increment is already built. Fix every item of the review fixes, in the order given. Do not change scope and do not rewrite unrelated code.",
  tests:
    "For each security or correctness finding, add a regression test that fails before the fix and passes after it, where practical. Never delete or weaken a test to make it pass.",
  clarify:
    "If an item cannot be fixed within the approved spec, stop and return status needs_clarification with your questions in scopeQuestions.",
  output:
    "Report the result in the output schema: status, a summary, the tests you added, which tests cover each criterion you touched, any scope questions, and in findingsAddressed one entry per finding id saying what you did.",
};

const USER = {
  intro:
    "Implement increment {incrementId} of the spec for task {taskId}. This is build attempt {attempt}.",
  spec: "The approved spec:",
  increment: "The increment to implement now:",
  done: "Increments already done (do not redo them):",
  noneDone: "No increments are done yet.",
  operator: "Instructions from the operator, which take precedence over earlier attempts:",
  retry:
    "The previous attempt failed verification. Fix these failures; do not weaken or delete tests to make them pass.",
  fixIntro:
    "Fix the review findings below for task {taskId}. This is fix round {round}, build attempt {attempt}. All increments of the spec are already built.",
  fixes: "The review findings to fix, highest priority first:",
  changedSincePlan:
    "The default branch changed after this plan was written. These changes are already in your worktree:",
  changedSincePlanEnd:
    "Build on the files as they are now. Keep the plan's scope. Do not undo these changes.",
};

/**
 * The preview convention (milestone 6 design 10.2), added to the user prompt of an increment unit
 * when the task has previews on, so a product follows it without a brain that predates it.
 */
export const PREVIEW_CONVENTION = [
  "This task has previews: the requester tries the app after verified increments. Make the app follow this convention:",
  "- A `preview` script starts the app for a preview. It listens on the port in `PORT` and only on `127.0.0.1`.",
  "- When `APP_PREVIEW` is `1`, every page shows a banner at the top with the text of `APP_PREVIEW_LABEL`, read on the server. Without the variable there is no banner.",
  "- A `seed:preview` script loads fictional sample data and one test user per role. With in-memory data, the app loads the same sample data at start when `APP_PREVIEW` is `1`. Never real data.",
  "- `PREVIEW.md` at the repository root lists the test users and what the sample data contains.",
  "- A preview does not read `.env` files. Settings come from the environment and from defaults in the code.",
  "If these already exist, keep them working.",
].join("\n");

export const PROMPT_VERSION = promptVersion(
  [
    RULES_BLOCK,
    JSON.stringify(APPEND),
    JSON.stringify(FIX_APPEND),
    JSON.stringify(USER),
    PREVIEW_CONVENTION,
  ].join("\n"),
);

export function builderCall(input: {
  task: Task;
  spec: Spec;
  unit: BuilderUnit;
  attempt: number;
  /** From the last failed CiReport. */
  ciFailure?: { summary: string; tail: string };
  operatorInstructions?: string;
  /**
   * What changed in the plan's files on the default branch since the plan (milestone 7 design
   * 5.6, `01-spec/turn-note.md`). Printed for an increment unit only.
   */
  changedSincePlan?: string;
  verifyCommands: { lint?: string; types?: string; test: string };
  /** Optional brain snapshot rendered into the appended system prompt. */
  brain?: BrainSnapshot;
  cwd: string;
  guard: ToolGuard;
  tools: string[];
  /** The brain tool server. With it, the brain block points at the brain tools. */
  toolServers?: AgentToolServer[];
  env?: Record<string, string>;
}): MachineCall<BuilderOutput> {
  const unit = input.unit;
  const increment = unit.kind === "increment" ? input.spec.increments[unit.index] : undefined;
  if (unit.kind === "increment" && !increment) {
    throw new Error(
      `increment index ${unit.index} is out of range (${input.spec.increments.length} increments)`,
    );
  }
  if (unit.kind === "fix" && unit.changes.length === 0) {
    throw new Error(`fix round ${unit.round} has no changes to make`);
  }
  const unitId = unit.kind === "fix" ? `R${unit.round}` : (increment?.id ?? "");
  const hasBrainTools = (input.toolServers ?? []).length > 0;
  const commands = [
    ...(input.verifyCommands.lint ? [`- lint: \`${input.verifyCommands.lint}\``] : []),
    ...(input.verifyCommands.types ? [`- types: \`${input.verifyCommands.types}\``] : []),
    `- test: \`${input.verifyCommands.test}\``,
  ];
  const roleLines =
    unit.kind === "increment"
      ? [APPEND.role, APPEND.tdd]
      : [FIX_APPEND.role, FIX_APPEND.tests, FIX_APPEND.clarify];
  const append = [
    ...(input.brain
      ? [
          renderBrainContext(input.brain, hasBrainTools ? { tools: true } : undefined),
          APPEND.conventions,
        ]
      : []),
    RULES_BLOCK,
    "<instructions>",
    ...roleLines.map((line) => `- ${line}`),
    ...(hasBrainTools ? [`- ${APPEND.brainTools}`] : []),
    `- ${fill(APPEND.commit, { taskId: input.task.id })}`,
    `- ${APPEND.never}`,
    `- ${APPEND.shell}`,
    `- ${APPEND.commands}`,
    ...commands.map((c) => `  ${c}`),
    `- ${unit.kind === "increment" ? APPEND.output : FIX_APPEND.output}`,
    "</instructions>",
  ].join("\n");

  const unitBlocks: string[] = [];
  if (unit.kind === "increment" && increment) {
    const criteriaById = new Map(input.spec.acceptanceCriteria.map((c) => [c.id, c]));
    const current = {
      id: increment.id,
      title: increment.title,
      ...(increment.description !== undefined ? { description: increment.description } : {}),
      criteria: increment.criteria.map((id) => ({
        id,
        text: criteriaById.get(id)?.text ?? "(unknown criterion)",
        checkedBy: criteriaById.get(id)?.checkedBy ?? "test",
      })),
    };
    const done = input.spec.increments.slice(0, unit.index).map((i) => ({
      id: i.id,
      title: i.title,
      ...(i.description !== undefined ? { description: i.description } : {}),
    }));
    unitBlocks.push(
      fill(USER.intro, {
        incrementId: increment.id,
        taskId: input.task.id,
        attempt: String(input.attempt),
      }),
      `${USER.spec}\n${jsonBlock("spec", input.spec)}`,
      `${USER.increment}\n${jsonBlock("increment", current)}`,
      done.length > 0 ? `${USER.done}\n${jsonBlock("done_increments", done)}` : USER.noneDone,
      ...(input.task.previews.mode !== "off" ? [PREVIEW_CONVENTION] : []),
    );
    const note = input.changedSincePlan?.trim();
    if (note) {
      unitBlocks.push(
        `<changed_since_plan>\n${USER.changedSincePlan}\n${note}\n${USER.changedSincePlanEnd}\n</changed_since_plan>`,
      );
    }
  } else if (unit.kind === "fix") {
    unitBlocks.push(
      fill(USER.fixIntro, {
        taskId: input.task.id,
        round: String(unit.round),
        attempt: String(input.attempt),
      }),
      `${USER.spec}\n${jsonBlock("spec", input.spec)}`,
      `${USER.fixes}\n${jsonBlock("review_fixes", unit.changes)}`,
    );
  }

  const prompt = [
    ...unitBlocks,
    ...(input.operatorInstructions
      ? [
          `${USER.operator}\n<operator_instructions>\n${input.operatorInstructions}\n</operator_instructions>`,
        ]
      : []),
    ...(input.ciFailure
      ? [
          `${USER.retry}\n<ci_failure>\n${input.ciFailure.summary}\n\n${input.ciFailure.tail}\n</ci_failure>`,
        ]
      : []),
  ].join("\n\n");

  return {
    machine: "builder",
    step: "build",
    incrementId: unitId,
    systemPrompt: { kind: "coding_agent", append },
    prompt,
    promptVersion: PROMPT_VERSION,
    cwd: input.cwd,
    tools: input.tools,
    ...(input.toolServers !== undefined ? { toolServers: input.toolServers } : {}),
    guard: input.guard,
    wireSchema: WIRE_SCHEMAS.builder,
    schema: BuilderOutputSchema,
    ...(input.env !== undefined ? { env: input.env } : {}),
  };
}
