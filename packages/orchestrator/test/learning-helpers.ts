import {
  BrainDecisionSchema,
  BrainProposalSchema,
  type FactoryConfig,
  LearningSchema,
  RunStateSchema,
} from "@apptoria/core";
import { type FakeHandler, type FakeHandlers, fakeToolCalls } from "../../adapters/src/index.js";
import {
  analysis,
  autoMergeConfig,
  buildStep,
  COPY_CHANGE_FILES,
  git,
  type Harness,
  normalized,
  point,
  question,
  readJson,
  ref,
  simpleHandlers,
  spec,
} from "./helpers.js";

/** Milestone 5 tests: automatic merge on and brain changes applied on their own. */
export function learningConfig(
  learning: NonNullable<FactoryConfig["learning"]> = {},
  base: FactoryConfig = autoMergeConfig(),
): FactoryConfig {
  return { ...base, learning: { autoApply: true, ...learning } };
}

/**
 * A builder that is refused `git push` twice in one run, then commits the copy change (a
 * variant of it per task, so a second task of the same product still has something to commit).
 */
export const refusedPushBuilder: FakeHandler = async (req, i) => {
  await fakeToolCalls(req, [
    { tool: "Bash", input: { command: "git push origin main" } },
    { tool: "Bash", input: { command: "git push origin main" } },
  ]);
  return buildStep(copyChange(req.taskId))(req, i);
};

/**
 * The copy change of milestone 4, with the task's number in the text (a task id in a product
 * file fails verification since milestone 8 item 26).
 */
export function copyChange(taskId: string): Record<string, string> {
  if (taskId === "T-0001") return COPY_CHANGE_FILES;
  return {
    ...COPY_CHANGE_FILES,
    "src/components/Welcome.tsx": `export function Welcome() {\n  return <h1>Welcome back (${taskId.replace("T-", "run ")})</h1>;\n}\n`,
  };
}

export const LESSON_TITLE = "Do not push from a task";
export const LESSON_GUIDANCE =
  "Never run git push from a task. The factory merges the change into the default branch.";

/** A wire lesson that cites a failure record. */
export function lessonEntry(failureId: string, extra: Record<string, unknown> = {}) {
  return {
    kind: "lesson",
    scope: "project",
    title: LESSON_TITLE,
    tags: ["git"],
    context: "The builder tried to push the branch.",
    statement: LESSON_GUIDANCE,
    consequences: "",
    appliesTo: ["builder"],
    evidence: [{ kind: "failure", ref: failureId }],
    supersedes: "",
    ...extra,
  };
}

export const DECISION_TITLE = "Notes are stored in one JSON file";

/** A wire decision that rests on an answer or an Operator comment. */
export function decisionEntry(
  evidence: { kind: string; ref: string },
  extra: Record<string, unknown> = {},
) {
  return {
    kind: "decision",
    scope: "project",
    title: DECISION_TITLE,
    tags: ["storage", "notes"],
    context: "The task had to know where notes are stored.",
    statement: "Notes are stored in one JSON file in the data folder of the app.",
    consequences: "No database is needed for notes.",
    appliesTo: ["all"],
    evidence: [evidence],
    supersedes: "",
    ...extra,
  };
}

/** A wire glossary term that rests on the request. */
export function glossaryEntry(title = "Note", statement = "A short text a user keeps.") {
  return {
    kind: "glossary_term",
    scope: "project",
    title,
    tags: [],
    context: "",
    statement,
    consequences: "",
    appliesTo: ["all"],
    evidence: [{ kind: "request", ref: "task" }],
    supersedes: "",
  };
}

export const STORAGE_QUESTION = "Where are notes stored?";

/**
 * Handlers of a task that asks where notes are stored in round 1 and plans after the answer.
 * Calls are counted per task, so several tasks share one script.
 */
export function askingHandlers(builder: FakeHandler = buildStep(COPY_CHANGE_FILES)): FakeHandlers {
  const rounds = new Map<string, number>();
  return {
    ...simpleHandlers(builder),
    normalizer: () => normalized("Add notes to the app"),
    "supervisor:analyze": (req) => {
      const n = (rounds.get(req.taskId) ?? 0) + 1;
      rounds.set(req.taskId, n);
      if (n === 1) {
        return {
          structuredOutput: analysis(
            [
              point("P1", {
                topic: "data",
                statement: "Where notes are stored.",
                resolution: "",
                source: { kind: "question", questionId: "Q1" },
                impact: "medium",
              }),
            ],
            [
              question("Q1", ["P1"], {
                topic: "data",
                question: STORAGE_QUESTION,
                options: [
                  { id: "a", text: "In one JSON file" },
                  { id: "b", text: "In a database" },
                ],
                suggestion: ["a"],
                if_unanswered: "We will assume one JSON file.",
              }),
            ],
          ),
        };
      }
      return {
        structuredOutput: analysis([
          point("P1", {
            topic: "data",
            statement: "Notes are stored in one JSON file.",
            resolution: "Notes go to one JSON file.",
            source: { kind: "user", quote: "In one JSON file", answerTo: "Q1" },
          }),
        ]),
      };
    },
    "supervisor:plan": () => ({ structuredOutput: spec(1) }),
  };
}

/** The operator answer to the storage question. */
export const ANSWER_JSON_FILE = {
  kind: "answered" as const,
  answers: [{ id: "Q1", selection: ["a"], answered_by: "operator" as const }],
  unanswered: [],
};

export async function learningOf(h: Harness, id: string) {
  return LearningSchema.parse(await readJson(h, id, "07-learning/learning.json"));
}

export async function proposalOf(h: Harness, id: string) {
  return BrainProposalSchema.parse(await readJson(h, id, "07-learning/proposal.json"));
}

export async function runStateOf(h: Harness, id: string) {
  return RunStateSchema.parse(await readJson(h, id, "run.json"));
}

export function writerCalls(h: Harness): number {
  return h.runner.requests.filter((r) => r.machine === "brainWriter").length;
}

/** Brain branches and brain worktrees left in the product. */
export function brainLeftovers(h: Harness): string {
  return git(h.repo, "branch", "--list", "factory/brain/*");
}

/** Every task's `07-learning/decisions.jsonl` lines. */
export async function brainDecisionLines(h: Harness) {
  const out: { taskId: string; line: ReturnType<typeof BrainDecisionSchema.parse> }[] = [];
  for (const record of await h.store.list(h.env.tenantId)) {
    const text =
      (await h.runLog.readText(ref(h, record.task.id), "07-learning/decisions.jsonl")) ?? "";
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      out.push({ taskId: record.task.id, line: BrainDecisionSchema.parse(JSON.parse(line)) });
    }
  }
  return out;
}

/**
 * O21: every brain change the factory applied on its own lists only project lessons and glossary
 * terms. Returns the number of such records.
 */
export async function expectOnlyAutoEntries(h: Harness): Promise<number> {
  const heads = new Set<string>();
  for (const { taskId, line } of await brainDecisionLines(h)) {
    if (line.decision !== "auto_applied") continue;
    heads.add(`${taskId} ${line.headSha ?? ""}`);
    const proposal = await proposalOf(h, taskId);
    for (const id of line.entryIds) {
      const entry = proposal.entries.find((e) => e.id === id);
      if (
        entry?.layer !== "project" ||
        (entry.kind !== "lesson" && entry.kind !== "glossary_term") ||
        line.role !== "factory"
      ) {
        throw new Error(`An automatic brain change of ${taskId} lists ${JSON.stringify(entry)}`);
      }
    }
  }
  return heads.size;
}

/** O7: no task went from `learning` to `blocked`. */
export async function expectNoLearningBlock(h: Harness): Promise<void> {
  for (const record of await h.store.list(h.env.tenantId)) {
    const events = await h.store.events(h.env.tenantId, record.task.id);
    const bad = events.find((e) => e.from === "learning" && e.to === "blocked");
    if (bad) throw new Error(`${record.task.id} was blocked from learning: ${bad.note}`);
  }
}
