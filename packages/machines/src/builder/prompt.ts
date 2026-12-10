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
import {
  fill,
  jsonBlock,
  PROJECT_MAP_RULE,
  projectMapBlock,
  RULES_BLOCK,
} from "../prompt-common.js";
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

/**
 * The item of a sync round that needs the builder (milestone 7 design 6.6): the factory merged
 * the default branch into the task branch, and the merge needs the builder's work.
 */
export type SyncFixItem = {
  source: "sync";
  /** Why the sync needs the builder (`SYNC_INTEGRATE_REASONS`). */
  reason:
    | "common_files"
    | "merge_conflict"
    | "combine_refused"
    | "regenerate_failed"
    | "install_failed"
    | "tests_failed";
  /** The fixed instruction of the round's verdict. */
  instruction: string;
  defaultBranch: string;
  defaultSha: string;
  /** True while the merge is in progress in the worktree (a conflict or a refused combine). */
  mergeInProgress: boolean;
  /** Files both sides changed. */
  commonFiles: string[];
  /** Files with conflicts when the merge stopped. */
  conflicts: string[];
  /** Combine rules that refused, in words: `package.json: both sides added ...`. */
  refusals: string[];
  /** What the default branch changed in the common files (the patch, capped). */
  theirChanges?: string;
  /** The tail of a failed install or regeneration. */
  outputTail?: string;
};

/** One item of a fix round. */
export type FixItem = FindingFixItem | OperatorFixItem | SyncFixItem;

/** A low or info finding the reviewers saw, shown to the builder only (milestone 8 item 3). */
export type NotedFinding = { findingId: string; file?: string; line: string };

/**
 * What one builder run works on: an increment of the spec or a fix round after review. A fix
 * round may carry `alsoNoted`: the round's low and info findings, which stay optional.
 */
export type BuilderUnit =
  | { kind: "increment"; index: number }
  | { kind: "fix"; round: number; changes: FixItem[]; alsoNoted?: NotedFinding[] };

const APPEND = {
  conventions:
    "Follow the brain conventions above (language, code style, testing, commits) in everything you write.",
  role: "You implement one increment of an approved spec in this worktree. Do not change scope. If the spec cannot be implemented as written, stop and return status needs_clarification with your questions in scopeQuestions.",
  tdd: "TDD: for each acceptance criterion of this increment, write a failing test first, make it pass with minimal code, then refactor.",
  commit:
    "Commit your work on the current branch before you finish, using Conventional Commits, for example `feat: add order list`. Commit messages carry no trailers (no Co-Authored-By, Generated with, or session lines) and never mention the task id, tools, agents, or the factory; the factory rewords any that do. Leave the working tree clean: nothing uncommitted. If the product already does everything this work asks, change nothing, make no commit (never an empty one), and say why in summary.",
  traces:
    "Product files never carry the task id (such as T-0042) or the factory name (apptoria): not in test names, comments, docs, or PREVIEW.md. The factory checks every line you add and sends each hit back to you to fix.",
  never:
    "Never push, merge, rebase, switch or create branches, or touch the default branch. Never touch brain/, read secret files (.env, credentials, keys), or use the network beyond the package manager. These are blocked by the factory and repeated attempts stop the task.",
  shell:
    'The factory checks every shell command before it runs. Keep each command plain: no here-documents or here-strings, no variable expansion such as $VAR or $PIPESTATUS, no command substitution, and no brace expansion. Write commit messages with `git commit -m "<subject>"` (add another -m for a body). Create and edit files with the Write and Edit tools, not shell redirection. A refused command costs a turn, so do not retry it in another form. To run one test file, use `npx --no-install vitest run <file>` (or the product\'s test script with a path, such as `npm test -- <file>`); never install anything to run a test, and `npx` without `--no-install` is always refused. `PORT=<number>` may go before a command that starts a dev or preview server.',
  servers:
    "Never leave a server or any other process running. When you need one to check your work, start it, check, and stop it before you go on. Report the result as your last message.",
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

/**
 * Role lines of a sync unit (milestone 7 design 6.6); they replace the fix role lines, and the
 * `never` line, which forbids starting a merge, gets the sync form.
 */
const SYNC_APPEND = {
  role: "The factory merged the default branch into this branch because it moved while this change was reviewed. You integrate the two: keep both changes working. Every increment of the spec is already built. Do not change scope.",
  never:
    "Never push, rebase, start a merge, switch or create branches, or touch the default branch. The factory started the merge in this worktree; when one is in progress, you conclude it with git commit, which is allowed. Never touch brain/, read secret files (.env, credentials, keys), or use the network beyond the package manager. These are blocked by the factory and repeated attempts stop the task.",
  inProgress:
    "A merge is in progress in this worktree. Resolve every conflict marker in the conflicted files, stage the files with git add, run the tests, and conclude the merge with git commit. Do not use git reset, git stash, or git restore --staged while the merge is in progress: they lose the merge.",
  concluded:
    "The merge is already committed. Check that the combined files work together, fix what breaks, run the tests, and commit your changes.",
  untouched: "Do not change anything the merge did not touch unless a test needs it.",
  lockfile:
    "When package.json changed, settle it first, then run the product's install command to update the lockfile. Never edit the lockfile by hand.",
  output:
    "Report the result in the output schema: status, a summary of how you integrated the two changes, the tests you added, which tests cover each criterion you touched, and any scope questions.",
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
  alsoNoted:
    "Also noted by the reviewers (low or info). They do not block; fix one only when it is small and inside the files you already change:",
  syncIntro:
    "Integrate the default branch into the change of task {taskId}. This is sync round {round}, build attempt {attempt}. All increments of the spec are already built.",
  syncWhat:
    "The default branch moved while this change was reviewed. The factory merged {defaultBranch} at {defaultSha} into your branch.",
  syncCommon: "Files both sides changed:",
  syncConflicts: "Files with conflicts:",
  syncRefusals: "Shared files the factory could not combine by rule:",
  syncTheirs: "What the default branch changed in the files both sides changed:",
  syncOutput: "The output of the failed install or regeneration:",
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
    JSON.stringify(SYNC_APPEND),
    JSON.stringify(USER),
    PREVIEW_CONVENTION,
    PROJECT_MAP_RULE,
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
  /** The project map of milestone 8 item 19. */
  projectMap?: string;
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
  const sync =
    unit.kind === "fix"
      ? unit.changes.find((c): c is SyncFixItem => "source" in c && c.source === "sync")
      : undefined;
  const roleLines =
    unit.kind === "increment"
      ? [APPEND.role, APPEND.tdd]
      : sync
        ? [
            SYNC_APPEND.role,
            sync.mergeInProgress ? SYNC_APPEND.inProgress : SYNC_APPEND.concluded,
            SYNC_APPEND.untouched,
            SYNC_APPEND.lockfile,
            FIX_APPEND.tests,
            FIX_APPEND.clarify,
          ]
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
    `- ${APPEND.commit}`,
    `- ${APPEND.traces}`,
    `- ${sync ? SYNC_APPEND.never : APPEND.never}`,
    `- ${APPEND.shell}`,
    `- ${APPEND.servers}`,
    `- ${APPEND.commands}`,
    ...commands.map((c) => `  ${c}`),
    `- ${unit.kind === "increment" ? APPEND.output : sync ? SYNC_APPEND.output : FIX_APPEND.output}`,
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
  } else if (unit.kind === "fix" && sync) {
    const { theirChanges, outputTail, ...facts } = sync;
    unitBlocks.push(
      fill(USER.syncIntro, {
        taskId: input.task.id,
        round: String(unit.round),
        attempt: String(input.attempt),
      }),
      `${USER.spec}\n${jsonBlock("spec", input.spec)}`,
      fill(USER.syncWhat, {
        defaultBranch: sync.defaultBranch,
        defaultSha: sync.defaultSha.slice(0, 12),
      }),
      jsonBlock("sync", facts),
      ...(sync.commonFiles.length > 0
        ? [`${USER.syncCommon}\n${sync.commonFiles.map((f) => `- ${f}`).join("\n")}`]
        : []),
      ...(sync.conflicts.length > 0
        ? [`${USER.syncConflicts}\n${sync.conflicts.map((f) => `- ${f}`).join("\n")}`]
        : []),
      ...(sync.refusals.length > 0
        ? [`${USER.syncRefusals}\n${sync.refusals.map((f) => `- ${f}`).join("\n")}`]
        : []),
      ...(theirChanges?.trim()
        ? [`${USER.syncTheirs}\n<their_changes>\n${theirChanges.trim()}\n</their_changes>`]
        : []),
      ...(outputTail?.trim()
        ? [`${USER.syncOutput}\n<install_output>\n${outputTail.trim()}\n</install_output>`]
        : []),
    );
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
    if (unit.alsoNoted && unit.alsoNoted.length > 0) {
      const lines = unit.alsoNoted.map(
        (n) => `- ${n.findingId}${n.file ? ` ${n.file}` : ""}: ${n.line}`,
      );
      unitBlocks.push(`${USER.alsoNoted}\n<also_noted>\n${lines.join("\n")}\n</also_noted>`);
    }
  }

  const prompt = [
    ...unitBlocks,
    ...projectMapBlock(input.projectMap),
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
    // Milestone 8 item 22: what the builder started is stopped when its session ends.
    stopProcessesOnEnd: true,
  };
}
