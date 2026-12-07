import {
  type BrainSnapshot,
  type BuilderOutput,
  BuilderOutputSchema,
  type Spec,
  type Task,
  type ToolGuard,
} from "@apptoria/core";
import { renderBrainContext } from "../brain-context.js";
import { fill, jsonBlock, RULES_BLOCK } from "../prompt-common.js";
import { promptVersion } from "../prompt-version.js";
import type { MachineCall } from "../run-machine.js";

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
};

export const PROMPT_VERSION = promptVersion(
  [RULES_BLOCK, JSON.stringify(APPEND), JSON.stringify(USER)].join("\n"),
);

export function builderCall(input: {
  task: Task;
  spec: Spec;
  incrementIndex: number;
  attempt: number;
  /** From the last failed CiReport. */
  ciFailure?: { summary: string; tail: string };
  operatorInstructions?: string;
  verifyCommands: { lint?: string; types?: string; test: string };
  /** Optional brain snapshot rendered into the appended system prompt. */
  brain?: BrainSnapshot;
  cwd: string;
  guard: ToolGuard;
  tools: string[];
  env?: Record<string, string>;
}): MachineCall<BuilderOutput> {
  const increment = input.spec.increments[input.incrementIndex];
  if (!increment) {
    throw new Error(
      `increment index ${input.incrementIndex} is out of range (${input.spec.increments.length} increments)`,
    );
  }
  const commands = [
    ...(input.verifyCommands.lint ? [`- lint: \`${input.verifyCommands.lint}\``] : []),
    ...(input.verifyCommands.types ? [`- types: \`${input.verifyCommands.types}\``] : []),
    `- test: \`${input.verifyCommands.test}\``,
  ];
  const append = [
    ...(input.brain ? [renderBrainContext(input.brain), APPEND.conventions] : []),
    RULES_BLOCK,
    "<instructions>",
    `- ${APPEND.role}`,
    `- ${APPEND.tdd}`,
    `- ${fill(APPEND.commit, { taskId: input.task.id })}`,
    `- ${APPEND.never}`,
    `- ${APPEND.shell}`,
    `- ${APPEND.commands}`,
    ...commands.map((c) => `  ${c}`),
    `- ${APPEND.output}`,
    "</instructions>",
  ].join("\n");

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
  const done = input.spec.increments.slice(0, input.incrementIndex).map((i) => ({
    id: i.id,
    title: i.title,
    ...(i.description !== undefined ? { description: i.description } : {}),
  }));

  const prompt = [
    fill(USER.intro, {
      incrementId: increment.id,
      taskId: input.task.id,
      attempt: String(input.attempt),
    }),
    `${USER.spec}\n${jsonBlock("spec", input.spec)}`,
    `${USER.increment}\n${jsonBlock("increment", current)}`,
    done.length > 0 ? `${USER.done}\n${jsonBlock("done_increments", done)}` : USER.noneDone,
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
    incrementId: increment.id,
    systemPrompt: { kind: "coding_agent", append },
    prompt,
    promptVersion: PROMPT_VERSION,
    cwd: input.cwd,
    tools: input.tools,
    guard: input.guard,
    wireSchema: BuilderOutputSchema,
    schema: BuilderOutputSchema,
    ...(input.env !== undefined ? { env: input.env } : {}),
  };
}
