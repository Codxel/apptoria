import { z } from "zod";
import { BRAIN_PATH_PATTERN, type BrainLayer, BrainLayerSchema } from "./analysis.js";
import { isCurrentDecision, LESSON_AUDIENCES, tokenize, wordOverlap } from "./brain-search.js";
import type { FactoryConfig } from "./config.js";
import { parseTaskId } from "./ids.js";
import type { BrainDecision, BrainEntry, BrainLesson } from "./ports.js";
import { TaskKindSchema } from "./task.js";

/** What the brain writer may propose (milestone 5 design 3.3). */
export const ENTRY_KINDS = ["decision", "lesson", "glossary_term", "convention"] as const;
export const EntryKindSchema = z.enum(ENTRY_KINDS);
export type EntryKind = z.infer<typeof EntryKindSchema>;

export const ENTRY_STATUSES = [
  "pending_approval",
  "pending_apply",
  "applied",
  "rejected",
  "duplicate",
  "reverted",
] as const;
export const EntryStatusSchema = z.enum(ENTRY_STATUSES);
export type EntryStatus = z.infer<typeof EntryStatusSchema>;

/** Statuses of entries that wait for the Operator or for applying. */
export const WAITING_ENTRY_STATUSES: readonly EntryStatus[] = ["pending_approval", "pending_apply"];

export const ENTRY_LEVELS = ["auto", "approval"] as const;
export const EntryLevelSchema = z.enum(ENTRY_LEVELS);
export type EntryLevel = z.infer<typeof EntryLevelSchema>;

export const LessonAudienceSchema = z.enum(LESSON_AUDIENCES);

export const EvidenceSchema = z.strictObject({
  kind: z.enum(["answer", "request", "spec", "review", "operator_comment", "failure"]),
  /** "R1/Q2", "task", "stack", "R2/security/F1", "approve", "<failure id>". */
  ref: z.string(),
});
export type Evidence = z.infer<typeof EvidenceSchema>;

const TagSchema = z.string().regex(/^[a-z0-9][a-z0-9-]*$/);

/** One proposed entry, as kept in `07-learning/proposal.json`. */
export const ProposedEntrySchema = z.strictObject({
  id: z.string().regex(/^E\d+$/),
  layer: BrainLayerSchema,
  kind: EntryKindSchema,
  title: z.string().min(3).max(100),
  tags: z.array(TagSchema).max(5),
  /** Decision: why it was needed. Lesson: the situation. */
  context: z.string().max(1200),
  /** The decision, the guidance, the definition, or the convention. */
  statement: z.string().min(1).max(1200),
  /** Decision only. */
  consequences: z.string().max(1200),
  appliesTo: z.array(LessonAudienceSchema).min(1),
  evidence: z.array(EvidenceSchema).min(1).max(6),
  /** Text the code copies verbatim from the task: the question and the answer behind an `answer` evidence. */
  quotes: z.array(z.string().max(600)).max(6),
  supersedes: z.string().regex(BRAIN_PATH_PATTERN).optional(),
  /** Failure signature a lesson answers; set by code from its `failure` evidence. */
  trigger: z.string().optional(),
  /** Set by `assessBrainEntry`, never by the model. */
  level: EntryLevelSchema,
  levelReason: z.string(),
  status: EntryStatusSchema,
  /** Why duplicate, why not applied, who rejected. */
  statusNote: z.string().optional(),
  applied: z
    .strictObject({
      path: z.string(),
      commitSha: z.string().optional(),
      mergeSha: z.string().optional(),
      at: z.iso.datetime(),
      by: z.string(),
    })
    .optional(),
});
export type ProposedEntry = z.infer<typeof ProposedEntrySchema>;

/** `07-learning/proposal.json`. */
export const BrainProposalSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  createdAt: z.iso.datetime(),
  /** The writer's one paragraph. */
  summary: z.string(),
  entries: z.array(ProposedEntrySchema),
});
export type BrainProposal = z.infer<typeof BrainProposalSchema>;

export const LEARNING_STATUSES = [
  "off",
  "nothing_to_learn",
  "nothing_new",
  "proposed",
  "skipped_budget",
  "skipped_pending_limit",
  "failed",
] as const;

/** `07-learning/learning.json`: the outcome of the step. */
export const LearningSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  status: z.enum(LEARNING_STATUSES),
  signals: z.array(z.string()),
  note: z.string(),
  finishedAt: z.iso.datetime(),
});
export type Learning = z.infer<typeof LearningSchema>;

/** `07-learning/input.json`: everything the brain writer may cite (design 6.2). Built by code. */
export const LearningInputSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  task: z.strictObject({
    id: z.string(),
    kind: TaskKindSchema,
    title: z.string(),
    description: z.string(),
    language: z.string(),
  }),
  /** Every question with its answer, or the assumption applied when it was not answered. Ref `R<round>/Q<n>`. */
  questions: z.array(
    z.strictObject({
      ref: z.string().regex(/^R\d+\/Q\d+$/),
      text: z.string(),
      /** The chosen option labels. */
      selected: z.array(z.string()),
      freeText: z.string().optional(),
      answeredBy: z.enum(["operator", "user"]).optional(),
      /** Set when the question was not answered. */
      assumption: z.string().optional(),
    }),
  ),
  /** Refs `stack`, `scope`, `AC<n>`. */
  spec: z
    .strictObject({
      goal: z.string(),
      stack: z.string(),
      scope: z.array(z.string()),
      outOfScope: z.array(z.string()),
      acceptanceCriteria: z.array(z.strictObject({ ref: z.string(), text: z.string() })),
      sensitiveAreas: z.array(z.string()),
      contradictions: z.array(z.string()),
    })
    .optional(),
  /** Per review round: the verdict, requested changes, waived findings. Refs `R<round>/<reviewer>/<findingId>`. */
  reviews: z.array(
    z.strictObject({
      round: z.number().int().min(1),
      decision: z.string(),
      decidedBy: z.string(),
      changes: z.array(
        z.strictObject({
          ref: z.string(),
          reviewer: z.string(),
          title: z.string(),
          instruction: z.string(),
        }),
      ),
      waived: z.array(z.strictObject({ ref: z.string(), reviewer: z.string(), title: z.string() })),
    }),
  ),
  /** Refs `approve`, `reject-<n>`, `plan-<n>`. */
  operatorComments: z.array(z.strictObject({ ref: z.string(), text: z.string() })),
  /** Guidance failure records of the product; the ref is the record id. */
  failures: z.array(
    z.strictObject({
      id: z.string(),
      kind: z.string(),
      machine: z.string().optional(),
      tool: z.string().optional(),
      ruleId: z.string().optional(),
      count: z.number().int().min(1),
      summary: z.string(),
      signature: z.string(),
    }),
  ),
  change: z.strictObject({
    files: z.array(
      z.strictObject({
        path: z.string(),
        status: z.string(),
        additions: z.number().int().min(0),
        deletions: z.number().int().min(0),
      }),
    ),
    /** The last review round's patch, cut by whole files at `maxPatchChars`. */
    patch: z.string(),
    patchTruncated: z.boolean(),
  }),
  /** The best matches of the brain for the task (design 6.2). */
  related: z.array(
    z.strictObject({
      path: z.string(),
      layer: BrainLayerSchema,
      title: z.string(),
      status: z.string(),
    }),
  ),
});
export type LearningInput = z.infer<typeof LearningInputSchema>;

/** Every evidence ref of a learning input with the evidence kind it stands for (design 6.2, 6.4). */
export function learningEvidenceRefs(input: LearningInput): Map<string, Evidence["kind"]> {
  const refs = new Map<string, Evidence["kind"]>();
  refs.set("task", "request");
  for (const q of input.questions) refs.set(q.ref, "answer");
  if (input.spec) {
    refs.set("stack", "spec");
    refs.set("scope", "spec");
    for (const c of input.spec.acceptanceCriteria) refs.set(c.ref, "spec");
  }
  for (const r of input.reviews) {
    for (const c of r.changes) refs.set(c.ref, "review");
    for (const w of r.waived) refs.set(w.ref, "review");
  }
  for (const c of input.operatorComments) refs.set(c.ref, "operator_comment");
  for (const f of input.failures) refs.set(f.id, "failure");
  return refs;
}

/** Why the brain gate does not let the factory apply a change on its own. Report order. */
export const BRAIN_GATE_BLOCKERS = [
  "path_not_allowed",
  "needs_approval",
  "auto_apply_off",
  "limit",
] as const;
export const BrainGateBlockerSchema = z.enum(BRAIN_GATE_BLOCKERS);
export type BrainGateBlocker = z.infer<typeof BrainGateBlockerSchema>;

/** Blockers an Operator approval clears. `path_not_allowed` and `limit` are never overridden. */
const OPERATOR_CLEARS: readonly BrainGateBlocker[] = ["needs_approval", "auto_apply_off"];

/**
 * `07-learning/brain-gate.json`: the `brain-gate` check, shaped like a check run (design 7.3).
 * `title` and `summary` come from `brainGateTexts` and are client-safe.
 */
export const BrainGateCheckSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    name: z.literal("brain-gate"),
    taskId: z.string(),
    tenantId: z.string(),
    projectId: z.string(),
    /** The brain commit. */
    headSha: z.string(),
    baseBranch: z.string(),
    entryIds: z.array(z.string()),
    /** Every path the commit touches. */
    files: z.array(z.string()),
    status: z.literal("completed"),
    conclusion: z.enum(["success", "action_required"]),
    blockers: z.array(BrainGateBlockerSchema),
    /** Code-generated, client-safe. */
    title: z.string(),
    /** Code-generated, client-safe. */
    summary: z.string(),
    completedAt: z.iso.datetime(),
  })
  .refine((c) => (c.conclusion === "success") === (c.blockers.length === 0), {
    message: "the conclusion is success exactly when there is no blocker",
    path: ["conclusion"],
  });
export type BrainGateCheck = z.infer<typeof BrainGateCheckSchema>;

/**
 * `07-learning/decision.json` and each line of `decisions.jsonl`: who applied, rejected, or
 * reverted which entries. Named `BrainChangeDecision` because `BrainDecision` is a decision
 * record of the brain (ports).
 */
export const BrainDecisionSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    taskId: z.string(),
    decision: z.enum(["auto_applied", "approved", "rejected", "reverted"]),
    /** The Operator's name, or "factory". */
    decidedBy: z.string().min(1),
    role: z.enum(["operator", "factory"]),
    decidedAt: z.iso.datetime(),
    entryIds: z.array(z.string()).min(1),
    /** The brain commit, when one was made. */
    headSha: z.string().optional(),
    comments: z.string().optional(),
    merge: z
      .strictObject({
        baseBranch: z.string(),
        mergeSha: z.string(),
        strategy: z.literal("merge_commit"),
      })
      .optional(),
  })
  .refine((d) => (d.role === "factory") === (d.decision === "auto_applied"), {
    message: "only the factory applies on its own, and the factory does nothing else",
    path: ["role"],
  });
export type BrainChangeDecision = z.infer<typeof BrainDecisionSchema>;

/** Learning settings (design 3.6). `learning` in the factory config overrides them. */
export const LEARNING_DEFAULTS = {
  enabled: true,
  autoApply: true,
  maxLessonsPerTask: 3,
  maxDecisionsPerTask: 2,
  maxGlossaryPerTask: 3,
  maxConventionsPerTask: 1,
  maxActiveLessons: 60,
  maxPendingEntries: 20,
  maxPatchChars: 30_000,
  decisionIndexLines: 40,
  otherPathLines: 30,
  guidanceLines: 6,
  guidanceChars: 1500,
  guidanceRepeat: 2,
  defectRepeatTasks: 3,
  maxFailuresInInput: 20,
} as const;
export type LearningSettings = {
  -readonly [K in keyof typeof LEARNING_DEFAULTS]: (typeof LEARNING_DEFAULTS)[K] extends boolean
    ? boolean
    : number;
};

/** The config's `learning` block over `LEARNING_DEFAULTS`. */
export function learningSettings(config?: Pick<FactoryConfig, "learning">): LearningSettings {
  const own = config?.learning ?? {};
  const out = { ...LEARNING_DEFAULTS } as LearningSettings;
  for (const [key, value] of Object.entries(own)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** Lines allowed under `## Learned conventions` (design 8.5). */
export const MAX_LEARNED_CONVENTIONS = 20;

/** The branch of a brain change: `factory/brain/T-0042` (design 4.1). */
export function brainBranchName(taskId: string): string {
  parseTaskId(taskId);
  return `factory/brain/${taskId}`;
}

/** The worktree folder name of a brain change: `T-0042-brain`. */
export function brainWorkspaceId(taskId: string): string {
  parseTaskId(taskId);
  return `${taskId}-brain`;
}

/**
 * The two commit messages of a brain change. Fixed texts without the task id (milestone 8 item
 * 24): the product history holds no factory trace, and the task id stays in the audit log. The
 * id is still checked, so a caller cannot pass something else.
 */
export function brainCommitMessage(taskId: string): string {
  parseTaskId(taskId);
  return "Record project notes";
}
export function brainMergeMessage(taskId: string): string {
  parseTaskId(taskId);
  return "Merge project notes";
}

/** The two commit messages of a revert (design 7.5). Fixed texts, like the ones above. */
export function brainRevertCommitMessage(taskId: string): string {
  parseTaskId(taskId);
  return "Withdraw project notes";
}
export function brainRevertMergeMessage(taskId: string): string {
  parseTaskId(taskId);
  return "Merge withdrawn project notes";
}

/** The status a reverted decision gets (design 7.5). */
export function withdrawnStatus(taskId: string): string {
  parseTaskId(taskId);
  return `withdrawn (${taskId} reverted)`;
}

/**
 * The two commands `apptoria brain promote <path>` prints (design 7.6): a branch in the factory
 * clone, and a copy of the learned lesson into its tracked `brain/lessons/`. Writes nothing; the
 * Operator commits and opens a normal pull request. `windows` picks PowerShell's `Copy-Item`.
 */
export function brainPromoteCommands(input: {
  /** `brain/lessons/<name>.md`. */
  path: string;
  /** The absolute path of the learned file. */
  learnedFile: string;
  /** The factory clone. */
  factoryRoot: string;
  windows: boolean;
}): string[] {
  const path = input.path.replaceAll("\\", "/");
  if (!isLessonPath(path)) {
    throw new Error(`Only a lesson can be promoted: brain/lessons/<name>.md, got ${path}`);
  }
  const name = path.slice("brain/lessons/".length);
  const branch = `brain/promote-${name.replace(/\.md$/, "").slice(0, 60)}`;
  const sep = input.windows ? "\\" : "/";
  const target = [input.factoryRoot.replace(/[\\/]+$/, ""), "brain", "lessons", name].join(sep);
  return [
    `git -C "${input.factoryRoot}" switch -c ${branch}`,
    input.windows
      ? `Copy-Item "${input.learnedFile}" "${target}"`
      : `cp "${input.learnedFile}" "${target}"`,
  ];
}

/** Slug of a title by the rule of `taskBranchName`: ASCII, lowercase, dashes, 40 characters. */
export function brainSlug(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "entry";
}

// Levels and the gate (design 3.4 and 7.3).

/** Rules only raise. Anything not listed as auto needs approval. */
export function assessBrainEntry(entry: Pick<ProposedEntry, "layer" | "kind" | "supersedes">): {
  level: EntryLevel;
  reason: string;
} {
  if (entry.layer !== "project") {
    return { level: "approval", reason: "a factory-scope entry reaches every product" };
  }
  if (entry.supersedes !== undefined) {
    return { level: "approval", reason: "it replaces an existing entry" };
  }
  if (entry.kind === "decision") {
    return { level: "approval", reason: "a decision binds every later task of the product" };
  }
  if (entry.kind === "convention") {
    return { level: "approval", reason: "a convention binds every later task of the product" };
  }
  if (entry.kind === "lesson") {
    return { level: "auto", reason: "a project lesson is guidance only" };
  }
  if (entry.kind === "glossary_term") {
    return { level: "auto", reason: "a project glossary term is a definition only" };
  }
  return { level: "approval", reason: "not listed as automatic" };
}

export type BrainFileOp = "add" | "status_line" | "append" | "delete";

/** Core files no brain change may touch, for either actor (design 3.4). */
const NEVER_TOUCHED = new Set([
  "brain/security.md",
  "brain/factory.json",
  "brain/product.md",
  "brain/architecture.md",
  "brain/ui.md",
  "brain/readme.md",
]);

function fileLevel(path: string, op: BrainFileOp): EntryLevel | "not_allowed" {
  if (op === "delete") return "not_allowed";
  if (!BRAIN_PATH_PATTERN.test(path)) return "not_allowed";
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return "not_allowed";
  const lower = path.toLowerCase();
  if (NEVER_TOUCHED.has(lower)) return "not_allowed";
  const inLessons = /^brain\/lessons\/[^/]+\.md$/.test(lower);
  const inDecisions = /^brain\/decisions\/[^/]+\.md$/.test(lower);
  if (op === "add" && inLessons) return "auto";
  if (op === "status_line" && inLessons) return "auto";
  if (op === "append" && lower === "brain/glossary.md") return "auto";
  if (op === "add" && inDecisions) return "approval";
  if (op === "status_line" && inDecisions) return "approval";
  if (op === "append" && lower === "brain/conventions.md") return "approval";
  return "not_allowed";
}

/** The paths a brain commit may touch, by what the code generated. Checked again on the final file list. */
export function assessBrainFiles(files: readonly { path: string; op: BrainFileOp }[]): {
  level: EntryLevel;
  notAllowed: string[];
} {
  let level: EntryLevel = "auto";
  const notAllowed: string[] = [];
  for (const f of files) {
    const l = fileLevel(f.path, f.op);
    if (l === "not_allowed") notAllowed.push(f.path);
    else if (l === "approval") level = "approval";
  }
  return { level, notAllowed };
}

export type BrainGateDecision = {
  conclusion: "success" | "action_required";
  blockers: BrainGateBlocker[];
};

function learnedConventionLines(text: string): number {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let inside = false;
  let n = 0;
  for (const line of lines) {
    const t = line.trim();
    if (/^#{1,2}\s/.test(t)) {
      inside = /^##\s+learned conventions\s*$/i.test(t);
      continue;
    }
    if (inside && t.startsWith("- ")) n++;
  }
  return n;
}

/**
 * Pure (design 7.3). `success` only for allowed automatic files with applying on its own on and
 * within the limits. Blockers in the order of `BRAIN_GATE_BLOCKERS`.
 */
export function decideBrainGate(input: {
  files: readonly { path: string; op: BrainFileOp; text?: string }[];
  autoApply: boolean;
  limits?: {
    maxLessonsPerTask?: number;
    maxDecisionsPerTask?: number;
    maxLearnedConventions?: number;
  };
}): BrainGateDecision {
  const blockers: BrainGateBlocker[] = [];
  const { level, notAllowed } = assessBrainFiles(input.files);
  if (notAllowed.length > 0) blockers.push("path_not_allowed");
  if (level === "approval") blockers.push("needs_approval");
  if (!input.autoApply) blockers.push("auto_apply_off");
  const limits = {
    maxLessonsPerTask: input.limits?.maxLessonsPerTask ?? LEARNING_DEFAULTS.maxLessonsPerTask,
    maxDecisionsPerTask: input.limits?.maxDecisionsPerTask ?? LEARNING_DEFAULTS.maxDecisionsPerTask,
    maxLearnedConventions: input.limits?.maxLearnedConventions ?? MAX_LEARNED_CONVENTIONS,
  };
  const adds = (re: RegExp) =>
    input.files.filter((f) => f.op === "add" && re.test(f.path.toLowerCase())).length;
  const conventions = input.files.find(
    (f) => f.path.toLowerCase() === "brain/conventions.md" && f.text !== undefined,
  );
  if (
    adds(/^brain\/lessons\//) > limits.maxLessonsPerTask ||
    adds(/^brain\/decisions\//) > limits.maxDecisionsPerTask ||
    (conventions?.text !== undefined &&
      learnedConventionLines(conventions.text) > limits.maxLearnedConventions)
  ) {
    blockers.push("limit");
  }
  return { conclusion: blockers.length === 0 ? "success" : "action_required", blockers };
}

export type BrainGateAllowance = { allowed: true } | { allowed: false; reason: string };

/** Pure. The single rule every brain change path and the hook use (design 3.4). */
export function brainGateAllows(input: {
  headSha: string;
  actor: "factory" | "operator";
  check?: BrainGateCheck;
  decision?: BrainChangeDecision;
}): BrainGateAllowance {
  const { check } = input;
  if (!check) return { allowed: false, reason: "no brain-gate check was recorded for this change" };
  if (check.headSha !== input.headSha) {
    return { allowed: false, reason: "the brain-gate check is for another head" };
  }
  if (input.actor === "factory") {
    if (check.conclusion !== "success") {
      return {
        allowed: false,
        reason: `the brain-gate check needs approval (${check.blockers.join(", ")})`,
      };
    }
    return { allowed: true };
  }
  const { decision } = input;
  if (!decision) {
    return { allowed: false, reason: "no Operator decision was recorded for this change" };
  }
  if (
    decision.role !== "operator" ||
    (decision.decision !== "approved" && decision.decision !== "reverted")
  ) {
    return { allowed: false, reason: "the latest decision is not an Operator approval" };
  }
  if (decision.headSha !== input.headSha) {
    return { allowed: false, reason: "the Operator approved another head" };
  }
  const hard = check.blockers.filter((b) => !OPERATOR_CLEARS.includes(b));
  if (hard.length > 0) {
    return {
      allowed: false,
      reason: `an Operator approval cannot clear ${hard.join(", ")}`,
    };
  }
  return { allowed: true };
}

/** Pure. What the merge hook asks: is this head cleared by either actor (design 7.7). */
export function brainGateClearsHead(input: {
  headSha: string;
  check?: BrainGateCheck;
  decision?: BrainChangeDecision;
}): BrainGateAllowance {
  const factory = brainGateAllows({ ...input, actor: "factory" });
  if (factory.allowed) return factory;
  const operator = brainGateAllows({ ...input, actor: "operator" });
  if (operator.allowed) return operator;
  return { allowed: false, reason: `${factory.reason}; ${operator.reason}` };
}

/** One client-safe phrase per blocker. */
export const BRAIN_GATE_BLOCKER_TEXT: Readonly<Record<BrainGateBlocker, string>> = {
  path_not_allowed: "the change touches a file that project notes may not change",
  needs_approval: "the notes need approval",
  auto_apply_off: "applying notes automatically is off",
  limit: "the change holds more notes than allowed",
};

/** The check's `title` and `summary`, from a fixed table. Client-safe by construction. */
export function brainGateTexts(input: {
  conclusion: "success" | "action_required";
  blockers: readonly BrainGateBlocker[];
}): { title: string; summary: string } {
  if (input.conclusion === "success" || input.blockers.length === 0) {
    return {
      title: "Project notes. Applied automatically.",
      summary:
        "The change only adds notes that may be applied automatically, and applying them automatically is on.",
    };
  }
  const first = input.blockers[0] as BrainGateBlocker;
  return {
    title: `Project notes. Waiting for approval: ${BRAIN_GATE_BLOCKER_TEXT[first]}.`,
    summary: `Waiting for approval because ${input.blockers.map((b) => BRAIN_GATE_BLOCKER_TEXT[b]).join("; ")}.`,
  };
}

// Brain files (design 3.5).

function splitLines(text: string): { lines: string[]; eol: string } {
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  return { lines: text.replace(/\r\n?/g, "\n").split("\n"), eol };
}

/**
 * Parses a decision record header: `# NNNN. Title`, `- Status: ...`, `- Tags: a, b`, and the first
 * paragraph under `## Decision`. Returns undefined when the title line does not match.
 */
export function parseDecision(
  text: string,
  layer: BrainLayer,
  path: string,
): BrainDecision | undefined {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let id: string | undefined;
  let title = "";
  let status = "";
  let tags: string[] = [];
  let decision = "";
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).trim();
    const heading = /^#\s+(\d{4})\.\s+(.+)$/.exec(line);
    if (heading && id === undefined) {
      id = heading[1] as string;
      title = (heading[2] as string).trim();
      continue;
    }
    const field = /^-\s+(Status|Tags):\s*(.*)$/i.exec(line);
    if (field) {
      const value = (field[2] as string).trim();
      if ((field[1] as string).toLowerCase() === "status") {
        if (!status) status = value;
      } else if (tags.length === 0) {
        tags = splitList(value);
      }
      continue;
    }
    if (/^##\s+Decision\s*$/i.test(line) && !decision) {
      decision = firstParagraph(lines, i + 1);
    }
  }
  if (id === undefined) return undefined;
  return { layer, path, id, title, status, tags, decision };
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((t) => t.trim())
    .filter((t) => t.length > 0);
}

function firstParagraph(lines: readonly string[], from: number): string {
  const paragraph: string[] = [];
  let j = from;
  while (j < lines.length && (lines[j] as string).trim() === "") j++;
  for (; j < lines.length; j++) {
    const next = (lines[j] as string).trim();
    if (next === "" || next.startsWith("#")) break;
    paragraph.push(next);
  }
  return paragraph.join(" ");
}

/**
 * Parses a lesson file (design 3.5): `# Title`, the `- Status`, `- Date`, `- Applies to`,
 * `- Tags`, and `- Trigger` lines, and the first paragraph under `## Guidance`. A lesson without
 * a status line counts as active; without `Applies to`, as for every machine. The trigger is
 * the last word of its line (the failure signature).
 */
export function parseLesson(text: string, layer: BrainLayer, path: string): BrainLesson {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  let title: string | undefined;
  const fields: Record<string, string> = {};
  let guidance = "";
  let inHeader = true;
  for (let i = 0; i < lines.length; i++) {
    const line = (lines[i] as string).trim();
    const heading = /^#\s+(.+)$/.exec(line);
    if (heading && title === undefined) {
      title = (heading[1] as string).trim();
      continue;
    }
    if (/^##\s/.test(line)) {
      inHeader = false;
      if (/^##\s+Guidance\s*$/i.test(line) && !guidance) guidance = firstParagraph(lines, i + 1);
      continue;
    }
    const field: RegExpExecArray | null = inHeader
      ? /^-\s+(Status|Date|Applies to|Tags|Trigger):\s*(.*)$/i.exec(line)
      : null;
    if (field) {
      const key = (field[1] as string).toLowerCase();
      if (fields[key] === undefined) fields[key] = (field[2] as string).trim();
    }
  }
  const known = new Set<string>(LESSON_AUDIENCES);
  const appliesTo =
    fields["applies to"] === undefined
      ? ["all"]
      : splitList(fields["applies to"])
          .map((a) => a.toLowerCase())
          .filter((a) => known.has(a));
  const trigger = fields.trigger?.split(/\s+/).filter(Boolean).pop();
  return {
    layer,
    path,
    title: title ?? (path.split("/").pop() as string).replace(/\.md$/, ""),
    status: fields.status === undefined || fields.status === "" ? "active" : fields.status,
    date: fields.date ?? "",
    appliesTo,
    tags: splitList(fields.tags ?? ""),
    ...(trigger ? { trigger } : {}),
    guidance,
  };
}

/** True for `brain/lessons/<name>.md`. */
export function isLessonPath(path: string): boolean {
  return /^brain\/lessons\/[^/]+\.md$/.test(path);
}

/** True for `brain/decisions/<name>.md`. */
export function isDecisionPath(path: string): boolean {
  return /^brain\/decisions\/[^/]+\.md$/.test(path);
}

/** The quote of one answered question, as it goes into `quotes` and the decision file. */
export function formatAnswerQuote(input: {
  question: string;
  answer: string;
  answeredBy: string;
}): string {
  const one = (t: string) => t.replace(/\s+/g, " ").trim();
  const text = `Question: "${one(input.question)}" Answer (${input.answeredBy}): "${one(input.answer)}"`;
  return text.length > 600 ? `${text.slice(0, 597)}...` : text;
}

/** A decision file in the format of `docs/brain.md`, so `parseDecision` reads it unchanged. */
export function renderDecision(input: {
  number: string;
  title: string;
  date: string;
  taskId: string;
  actor: "factory" | "operator";
  layer: BrainLayer;
  tags: readonly string[];
  context: string;
  quotes: readonly string[];
  statement: string;
  consequences: string;
}): string {
  const author =
    input.actor === "operator"
      ? `factory (task ${input.taskId}), approved by the Operator`
      : `factory (task ${input.taskId})`;
  const lines = [
    `# ${input.number}. ${oneLine(input.title)}`,
    "",
    "- Status: accepted",
    `- Date: ${input.date}`,
    `- Author: ${author}`,
    `- Scope: ${input.layer}`,
    ...(input.tags.length > 0 ? [`- Tags: ${input.tags.join(", ")}`] : []),
    "",
    "## Context",
    ...(input.context.trim() ? [input.context.trim()] : []),
  ];
  if (input.quotes.length > 0) {
    if (input.context.trim()) lines.push("");
    lines.push(`Settled in task ${input.taskId}:`);
    for (const q of input.quotes) lines.push(`- ${oneLine(q)}`);
  }
  lines.push("", "## Decision", input.statement.trim(), "");
  lines.push("## Consequences", ...(input.consequences.trim() ? [input.consequences.trim()] : []));
  return `${lines.join("\n")}\n`;
}

/** A lesson file (design 3.5). */
export function renderLesson(input: {
  title: string;
  date: string;
  taskId: string;
  layer: BrainLayer;
  appliesTo: readonly string[];
  tags: readonly string[];
  trigger?: string;
  context: string;
  statement: string;
  evidence: readonly string[];
}): string {
  const lines = [
    `# ${oneLine(input.title)}`,
    "",
    "- Status: active",
    `- Date: ${input.date}`,
    `- Author: factory (task ${input.taskId})`,
    `- Scope: ${input.layer}`,
    `- Applies to: ${input.appliesTo.join(", ")}`,
    ...(input.tags.length > 0 ? [`- Tags: ${input.tags.join(", ")}`] : []),
    ...(input.trigger ? [`- Trigger: ${input.trigger}`] : []),
    "",
    "## Situation",
    ...(input.context.trim() ? [input.context.trim()] : []),
    "",
    "## Guidance",
    oneLine(input.statement),
    "",
    "## Evidence",
    ...input.evidence.map((e) => `- ${input.taskId}: ${oneLine(e)}`),
  ];
  return `${lines.join("\n")}\n`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** Rewrites the first `- Status:` line, or adds one after the title when there is none. */
export function setStatusLine(text: string, status: string): string {
  const { lines, eol } = splitLines(text);
  const at = lines.findIndex((l) => /^-\s+Status:/i.test(l.trim()));
  if (at !== -1) {
    lines[at] = `- Status: ${status}`;
  } else {
    const title = lines.findIndex((l) => /^#\s/.test(l.trim()));
    lines.splice(title + 1, 0, ...(title === -1 ? [] : [""]), `- Status: ${status}`);
  }
  return lines.join(eol);
}

/**
 * Removes the first line equal to `line` (trimmed) and returns the text, or undefined when no
 * such line is there. The line ending of the text is kept.
 */
export function removeLine(text: string, line: string): string | undefined {
  const { lines, eol } = splitLines(text);
  const at = lines.findIndex((l) => l.trim() === line.trim());
  if (at === -1) return undefined;
  lines.splice(at, 1);
  return lines.join(eol);
}

/**
 * Appends `line` at the end of the section under `heading` (`## Terms`), adding the heading at
 * the end of the file when it is missing, and the file when `text` is undefined.
 */
export function appendUnderHeading(
  text: string | undefined,
  heading: string,
  line: string,
): string {
  if (text === undefined || text.trim() === "") return `${heading}\n\n${line}\n`;
  const { lines, eol } = splitLines(text);
  const start = lines.findIndex((l) => l.trim().toLowerCase() === heading.toLowerCase());
  if (start === -1) {
    while (lines.length > 0 && (lines[lines.length - 1] as string).trim() === "") lines.pop();
    lines.push("", heading, "", line, "");
    return lines.join(eol);
  }
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^#{1,2}\s/.test((lines[i] as string).trim())) {
      end = i;
      break;
    }
  }
  let last = end - 1;
  while (last > start && (lines[last] as string).trim() === "") last--;
  const insertAt = last + 1;
  const block = last === start ? ["", line] : [line];
  lines.splice(insertAt, 0, ...block);
  if (
    insertAt + block.length < lines.length &&
    (lines[insertAt + block.length] as string).trim() !== ""
  ) {
    lines.splice(insertAt + block.length, 0, "");
  }
  if ((lines[lines.length - 1] as string) !== "") lines.push("");
  return lines.join(eol);
}

/** The heading glossary terms go under. */
export const GLOSSARY_HEADING = "## Terms";
/** The heading learned conventions go under. */
export const CONVENTIONS_HEADING = "## Learned conventions";

export function glossaryLine(entry: Pick<ProposedEntry, "title" | "statement">): string {
  return `- **${oneLine(entry.title)}**: ${oneLine(entry.statement)}`;
}

export function conventionLine(statement: string, taskId: string): string {
  return `- ${oneLine(statement)} (${taskId})`;
}

/** True when the glossary already defines a term with this title (case-insensitive). */
export function glossaryHasTerm(text: string, title: string): boolean {
  const want = oneLine(title).toLowerCase();
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .some((l) => {
      const m = /^-\s+\*\*(.+?)\*\*/.exec(l.trim());
      return m !== null && oneLine(m[1] as string).toLowerCase() === want;
    });
}

/** A decision or lesson of the brain, for the duplicate check (design 6.4). */
export type BrainItem = {
  kind: "decision" | "lesson";
  layer: BrainLayer;
  path: string;
  title: string;
  /** Decision paragraph or guidance. */
  body: string;
  status: string;
  active: boolean;
  trigger?: string;
  date?: string;
};

/** The decisions and lessons among brain entries, parsed. */
export function brainItemsOf(entries: readonly BrainEntry[]): BrainItem[] {
  const out: BrainItem[] = [];
  for (const e of entries) {
    if (isDecisionPath(e.path)) {
      const d = parseDecision(e.text, e.layer, e.path);
      if (!d) continue;
      out.push({
        kind: "decision",
        layer: e.layer,
        path: e.path,
        title: d.title,
        body: d.decision,
        status: d.status,
        active: isCurrentDecision(d.status),
      });
    } else if (isLessonPath(e.path)) {
      const l = parseLesson(e.text, e.layer, e.path);
      out.push({
        kind: "lesson",
        layer: e.layer,
        path: e.path,
        title: l.title,
        body: l.guidance,
        status: l.status,
        active: /^\s*active\s*$/i.test(l.status),
        ...(l.trigger ? { trigger: l.trigger } : {}),
        date: l.date,
      });
    }
  }
  return out;
}

/** Word overlap at or above which two entries are the same (design 6.4). */
export const DUPLICATE_OVERLAP = 0.8;

/**
 * The active item of the same kind and layer that this entry repeats: the same trigger, or a
 * word overlap of `title + statement` of 0.8 or more. `exclude` is the path the entry supersedes.
 */
export function findDuplicate(
  entry: Pick<ProposedEntry, "kind" | "layer" | "title" | "statement" | "trigger">,
  items: readonly BrainItem[],
  exclude?: string,
): BrainItem | undefined {
  if (entry.kind !== "decision" && entry.kind !== "lesson") return undefined;
  const text = `${entry.title} ${entry.statement}`;
  return items.find(
    (i) =>
      i.active &&
      i.kind === entry.kind &&
      i.layer === entry.layer &&
      i.path !== exclude &&
      ((entry.trigger !== undefined && i.trigger === entry.trigger) ||
        wordOverlap(text, `${i.title} ${i.body}`) >= DUPLICATE_OVERLAP),
  );
}

export type BrainFileWrite = {
  layer: BrainLayer;
  path: string;
  text: string;
  op: Exclude<BrainFileOp, "delete">;
};
export type MaterializedEntry =
  | { status: "write"; path: string }
  | { status: "applied"; path: string; note: string }
  | { status: "duplicate"; path: string; note: string }
  | { status: "stale"; note: string };

const sameText = (a: string, b: string) =>
  tokenize(a).join(" ") === tokenize(b).join(" ") && tokenize(a).length > 0;

/**
 * Turns entries into file writes against the brain at the tip (design 7.4 step 4). Pure and
 * deterministic. `existing` is every entry of the layers involved, as read at the tip.
 * - a decision gets the next number after the highest in `brain/decisions/`;
 * - `supersedes` rewrites the status line of the old file, or makes the entry `stale`;
 * - a lesson gets `YYYY-MM-DD-T-NNNN-<slug>.md`, with `-2`, `-3` on a clash;
 * - a glossary term or a convention appends its line; a term already defined is a duplicate;
 * - an entry already at the tip (a rerun) is `applied` with that path; one that repeats an active
 *   entry is a `duplicate`;
 * - beyond `maxActiveLessons`, the oldest active lessons whose trigger is not in `recentTriggers`
 *   are retired, one per new lesson.
 */
export function materializeEntries(
  entries: readonly ProposedEntry[],
  existing: readonly BrainEntry[],
  options: {
    taskId: string;
    /** `YYYY-MM-DD`. */
    date: string;
    maxActiveLessons: number;
    actor: "factory" | "operator";
    /** Failure signatures with a record in the last 90 days. */
    recentTriggers?: Iterable<string>;
    /** Evidence lines of each lesson, by entry id: failure summaries or finding titles. */
    evidenceNotes?: Readonly<Record<string, readonly string[]>>;
  },
): { files: BrainFileWrite[]; results: Record<string, MaterializedEntry>; retired: string[] } {
  parseTaskId(options.taskId);
  const texts = new Map<string, { layer: BrainLayer; text: string }>();
  const key = (layer: BrainLayer, path: string) => `${layer}:${path}`;
  for (const e of existing) texts.set(key(e.layer, e.path), { layer: e.layer, text: e.text });
  const ops = new Map<string, BrainFileWrite["op"]>();
  const order: string[] = [];
  const write = (layer: BrainLayer, path: string, text: string, op: BrainFileWrite["op"]) => {
    const k = key(layer, path);
    texts.set(k, { layer, text });
    if (!ops.has(k)) {
      ops.set(k, op);
      order.push(k);
    }
  };
  const items = (): BrainItem[] =>
    brainItemsOf(
      [...texts.entries()].map(([k, v]) => ({
        layer: v.layer,
        path: k.slice(k.indexOf(":") + 1),
        title: "",
        tags: [],
        text: v.text,
      })),
    );
  const paths = (layer: BrainLayer) =>
    [...texts.keys()]
      .filter((k) => k.startsWith(`${layer}:`))
      .map((k) => k.slice(layer.length + 1));

  const results: Record<string, MaterializedEntry> = {};
  const newLessons: { layer: BrainLayer; path: string }[] = [];
  for (const entry of entries) {
    const layer = entry.layer;
    const current = items().filter((i) => i.layer === layer);
    if (entry.kind === "glossary_term" || entry.kind === "convention") {
      const path = entry.kind === "glossary_term" ? "brain/glossary.md" : "brain/conventions.md";
      const text = texts.get(key(layer, path))?.text;
      const line =
        entry.kind === "glossary_term"
          ? glossaryLine(entry)
          : conventionLine(entry.statement, options.taskId);
      const has = (t: string | undefined, l: string) =>
        (t ?? "")
          .replace(/\r\n?/g, "\n")
          .split("\n")
          .some((x) => x.trim() === l);
      if (has(text, line)) {
        results[entry.id] = { status: "applied", path, note: "already in the file" };
        continue;
      }
      if (
        entry.kind === "glossary_term" &&
        text !== undefined &&
        glossaryHasTerm(text, entry.title)
      ) {
        results[entry.id] = {
          status: "duplicate",
          path,
          note: `the term is already defined in ${path}`,
        };
        continue;
      }
      if (
        entry.kind === "convention" &&
        text !== undefined &&
        text
          .replace(/\r\n?/g, "\n")
          .split("\n")
          .some((x) => sameText(x.replace(/\(T-\d+\)\s*$/, ""), entry.statement))
      ) {
        results[entry.id] = {
          status: "duplicate",
          path,
          note: `the convention is already in ${path}`,
        };
        continue;
      }
      const heading = entry.kind === "glossary_term" ? GLOSSARY_HEADING : CONVENTIONS_HEADING;
      write(layer, path, appendUnderHeading(text, heading, line), "append");
      results[entry.id] = { status: "write", path };
      continue;
    }

    const kindItems = current.filter((i) => i.kind === entry.kind);
    const rerun = kindItems.find(
      (i) =>
        i.title.trim().toLowerCase() === entry.title.trim().toLowerCase() &&
        sameText(i.body, entry.statement),
    );
    if (rerun) {
      results[entry.id] = { status: "applied", path: rerun.path, note: "already at the tip" };
      continue;
    }
    const dup = findDuplicate(entry, current, entry.supersedes);
    if (dup) {
      results[entry.id] = { status: "duplicate", path: dup.path, note: `repeats ${dup.path}` };
      continue;
    }
    let target: BrainItem | undefined;
    if (entry.supersedes !== undefined) {
      target = current.find((i) => i.path === entry.supersedes);
      if (!target || target.kind !== entry.kind || !target.active) {
        results[entry.id] = {
          status: "stale",
          note: target
            ? `${entry.supersedes} is no longer active (${target.status || "no status"})`
            : `${entry.supersedes} no longer exists`,
        };
        continue;
      }
    }
    let path: string;
    let text: string;
    if (entry.kind === "decision") {
      let max = 0;
      for (const p of paths(layer)) {
        const m = /^brain\/decisions\/(\d{4,})-/.exec(p);
        if (m) max = Math.max(max, Number(m[1]));
      }
      const number = String(max + 1).padStart(4, "0");
      path = `brain/decisions/${number}-${brainSlug(entry.title)}.md`;
      text = renderDecision({
        number,
        title: entry.title,
        date: options.date,
        taskId: options.taskId,
        actor: options.actor,
        layer,
        tags: entry.tags,
        context: entry.context,
        quotes: entry.quotes,
        statement: entry.statement,
        consequences: entry.consequences,
      });
      if (target) {
        const old = texts.get(key(layer, target.path))?.text ?? "";
        write(layer, target.path, setStatusLine(old, `superseded by ${number}`), "status_line");
      }
    } else {
      const base = `brain/lessons/${options.date}-${options.taskId}-${brainSlug(entry.title)}`;
      const taken = new Set(paths(layer));
      path = `${base}.md`;
      for (let n = 2; taken.has(path); n++) path = `${base}-${n}.md`;
      text = renderLesson({
        title: entry.title,
        date: options.date,
        taskId: options.taskId,
        layer,
        appliesTo: entry.appliesTo,
        tags: entry.tags,
        ...(entry.trigger !== undefined ? { trigger: entry.trigger } : {}),
        context: entry.context,
        statement: entry.statement,
        evidence:
          options.evidenceNotes?.[entry.id] ?? entry.evidence.map((e) => `${e.kind} ${e.ref}`),
      });
      if (target) {
        const old = texts.get(key(layer, target.path))?.text ?? "";
        const name = path.split("/").pop() as string;
        write(layer, target.path, setStatusLine(old, `superseded by ${name}`), "status_line");
      }
      newLessons.push({ layer, path });
    }
    write(layer, path, text, "add");
    results[entry.id] = { status: "write", path };
  }

  const retired: string[] = [];
  const recent = new Set(options.recentTriggers ?? []);
  for (const layer of ["project", "factory"] as const) {
    const added = newLessons.filter((l) => l.layer === layer).map((l) => l.path);
    if (added.length === 0) continue;
    const lessons = items().filter((i) => i.layer === layer && i.kind === "lesson" && i.active);
    const excess = Math.min(added.length, lessons.length - options.maxActiveLessons);
    if (excess <= 0) continue;
    const candidates = lessons
      .filter((l) => !added.includes(l.path))
      .filter((l) => l.trigger === undefined || !recent.has(l.trigger))
      .sort((a, b) => (a.date ?? "").localeCompare(b.date ?? "") || a.path.localeCompare(b.path));
    for (const l of candidates.slice(0, excess)) {
      const old = texts.get(key(layer, l.path))?.text ?? "";
      write(layer, l.path, setStatusLine(old, "retired"), "status_line");
      retired.push(l.path);
    }
  }

  const files = order.map((k) => {
    const v = texts.get(k) as { text: string };
    const v2 = v as { layer: BrainLayer; text: string };
    return {
      layer: v2.layer,
      path: k.slice(k.indexOf(":") + 1),
      text: v2.text,
      op: ops.get(k) as BrainFileWrite["op"],
    };
  });
  return { files, results, retired };
}
