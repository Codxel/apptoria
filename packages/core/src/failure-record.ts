import { createHash } from "node:crypto";
import { z } from "zod";
import { StepResultSchema } from "./audit.js";
import { MachineSchema } from "./config.js";
import {
  ENGINE_PERMISSION_RULE,
  FACTORY_DEFECT_CODES,
  type FailureCause,
  FailureCauseSchema,
} from "./failure.js";

/** What went wrong (milestone 5 design 3.2 and 5.1). */
export const FAILURE_KINDS = [
  "step_failed",
  "tool_denied",
  "verify_failed",
  "changes_requested",
  "operator_rejected",
  "limit",
  "merge_refused",
  "leak_blocked",
  "crash_limit",
  "preview_failed",
  /** Milestone 7 design 3.5: a sync that needed the builder; `code` holds the reason. */
  "sync_integrate",
  /** Milestone 8 item 34: the screenshot capture of a review round could not run. */
  "capture_failed",
] as const;
export const FailureKindSchema = z.enum(FAILURE_KINDS);
export type FailureKind = z.infer<typeof FailureKindSchema>;

/**
 * Who has to act on it: an agent (guidance), the factory code (defect), the Operator
 * (environment). `factory_defect` (milestone 8 item 34) is a failure code itself recognized as
 * caused by the factory, not by an agent or the product (`FACTORY_DEFECT_CODES`).
 */
export const FAILURE_CLASSES = [
  "guidance",
  "defect",
  "environment",
  "none",
  "factory_defect",
] as const;
export const FailureClassSchema = z.enum(FAILURE_CLASSES);
export type FailureClass = z.infer<typeof FailureClassSchema>;

/** Longest `summary` of a failure record (design 5.4). */
export const MAX_FAILURE_SUMMARY = 300;

/** One line of `failures.jsonl` (design 3.2). Written when the failure happens. */
export const FailureRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** `<taskId>#<n>`, n being the line of the record in `failures.jsonl`. */
  id: z.string(),
  taskId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  at: z.iso.datetime(),
  kind: FailureKindSchema,
  step: z.string().optional(),
  machine: MachineSchema.optional(),
  /** step_failed only. */
  cause: FailureCauseSchema.optional(),
  /** step_failed only (max_turns, refusal, ...). */
  result: StepResultSchema.optional(),
  /** Refused tool calls behind this record, grouped. */
  denied: z
    .array(
      z.strictObject({
        tool: z.string(),
        ruleId: z.string(),
        count: z.number().int().min(1),
      }),
    )
    .max(20),
  /**
   * preview_failed: the `PREVIEW_FAILURE_REASONS` value (milestone 6 design 3.5). sync_integrate:
   * the `SYNC_INTEGRATE_REASONS` value (milestone 7 design 3.5). Other kinds: a
   * `FACTORY_DEFECT_CODES` value (milestone 8 item 34).
   */
  code: z.string().optional(),
  /** One sentence, at most 300 characters, scrubbed (design 5.4). */
  summary: z.string().max(MAX_FAILURE_SUMMARY),
  /** Milestone 8 item 34: what the failed step cost, when known. */
  costUsd: z.number().min(0).optional(),
  /**
   * Milestone 8 item 34, tool_denied only: the refused call, scrubbed (the worktree is
   * `<worktree>`, other absolute paths `/outside`, secret values `***`), so the refusal can be
   * checked again against later tool rules. At most 2,000 characters of JSON.
   */
  call: z.strictObject({ tool: z.string(), input: z.string().max(2000) }).optional(),
  /** What groups repeats of the same failure in the same context (design 5.2). */
  signature: z.string(),
  class: FailureClassSchema,
  /** The rule of design 5.2 that set the class, for example "D1". */
  classRule: z.string(),
});
export type FailureRecord = z.infer<typeof FailureRecordSchema>;

const ABSOLUTE_PATH = /(^|[\s"'`=(<[{,;])((?:[A-Za-z]:)?\/[^\s"'`<>()[\]{},;]*)/g;

/**
 * Replaces absolute paths with `<root>` (design 5.2 and 5.4). Backslashes become slashes first,
 * so Windows and POSIX paths give the same text. A path under one of `roots`, under a
 * `worktrees/<task>` folder, or under the data folder keeps the part after that prefix.
 */
export function replaceAbsolutePaths(text: string, roots: readonly string[] = []): string {
  let out = text.replaceAll("\\", "/");
  const prefixes = roots
    .map((r) => r.replaceAll("\\", "/").replace(/\/+$/, ""))
    .filter((r) => r.length > 1)
    .sort((a, b) => b.length - a.length);
  for (const prefix of prefixes) {
    out = out.split(prefix).join("<root>");
  }
  return out.replace(ABSOLUTE_PATH, (_match, lead: string, path: string) => {
    const worktree = /\/worktrees\/[^/]+(\/.*)?$/.exec(path);
    if (worktree) return `${lead}<root>${worktree[1] ?? ""}`;
    const data = /\/\.apptoria(\/.*)?$/.exec(path);
    if (data) return `${lead}<root>${data[1] ?? ""}`;
    return `${lead}<root>`;
  });
}

/**
 * The grouping key of a reason or first error: digits removed, slashes normalized, absolute path
 * prefixes replaced by `<root>`. The idea of `failureFingerprint`, extended.
 */
export function failureKey(text: string, roots: readonly string[] = []): string {
  return replaceAbsolutePaths(text, roots).replace(/\d/g, "").replace(/\s+/g, " ").trim();
}

export type FailureSignatureInput = {
  kind: FailureKind;
  machine?: string;
  step?: string;
  tool?: string;
  ruleId?: string;
  cause?: FailureCause;
  /** The reason of a denial or the first error of a step. */
  reason?: string;
  /** Worktree and data folder prefixes to replace. */
  roots?: readonly string[];
};

/**
 * First 16 hex characters of the sha256 of `kind | machine | step | tool | ruleId | cause | key`
 * (design 5.2). The same refusal in the same step of two tasks has one signature.
 */
export function failureSignature(input: FailureSignatureInput): string {
  const parts = [
    input.kind,
    input.machine ?? "",
    input.step ?? "",
    input.tool ?? "",
    input.ruleId ?? "",
    input.cause ?? "",
    failureKey(input.reason ?? "", input.roots ?? []),
  ];
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 16);
}

/**
 * A `summary` built by code from a reason or first error (design 5.4): one line, at most 300
 * characters, secret values masked, absolute paths replaced by `<root>`.
 */
export function scrubFailureText(
  text: string,
  options: { secrets?: readonly string[]; roots?: readonly string[] } = {},
): string {
  let out = text;
  const secrets = [...(options.secrets ?? [])]
    .filter((s) => s.length >= 4)
    .sort((a, b) => b.length - a.length);
  for (const secret of secrets) out = out.split(secret).join("***");
  out = replaceAbsolutePaths(out, options.roots ?? [])
    .replace(/\s+/g, " ")
    .trim();
  if (out.length > MAX_FAILURE_SUMMARY) out = `${out.slice(0, MAX_FAILURE_SUMMARY - 3)}...`;
  return out;
}

/** What happened since, from the failure store (design 5.2). Counts include the record itself. */
export type FailureHistory = {
  /** Tasks with a record of this signature, any product. */
  tasksWithSignature: number;
  /** Records of this signature in this product. */
  recordsInProduct: number;
  /** A lesson was written for this signature. */
  lessonExists: boolean;
  /** Records of this signature after that lesson. */
  recordsAfterLesson: number;
};

export const NO_FAILURE_HISTORY: FailureHistory = {
  tasksWithSignature: 1,
  recordsInProduct: 1,
  lessonExists: false,
  recordsAfterLesson: 0,
};

type Classified = { class: FailureClass; rule: string };
type ClassifyInput = Pick<FailureRecord, "kind" | "cause" | "result" | "denied"> &
  Partial<Pick<FailureRecord, "code">>;
type ClassRule = {
  rule: string;
  class: FailureClass;
  when: (r: ClassifyInput, h: FailureHistory, o: { defectRepeatTasks: number }) => boolean;
};

const GUARD_RULE = /^(G|B|MCP)\d+[a-z]?$/;
const hasDenial = (r: ClassifyInput, rule: string) => r.denied.some((d) => d.ruleId === rule);
const previewCode = (r: ClassifyInput, codes: readonly string[]) =>
  r.kind === "preview_failed" && r.code !== undefined && codes.includes(r.code);
const isFactoryDefect = (r: ClassifyInput) =>
  r.kind !== "preview_failed" &&
  r.kind !== "sync_integrate" &&
  r.code !== undefined &&
  (FACTORY_DEFECT_CODES as readonly string[]).includes(r.code);

/** Design 5.2, in order. The first matching row wins. */
const CLASS_RULES: readonly ClassRule[] = [
  // Milestone 8 item 34: caused by the factory, recognized by code.
  { rule: "F1", class: "factory_defect", when: (r) => isFactoryDefect(r) },
  // Milestone 7 design 3.5: an overlap of two tasks is not a mistake of an agent.
  { rule: "N2", class: "none", when: (r) => r.kind === "sync_integrate" },
  { rule: "D1", class: "defect", when: (r) => hasDenial(r, ENGINE_PERMISSION_RULE) },
  { rule: "D2", class: "defect", when: (r) => r.cause === "engine_config" },
  { rule: "D3", class: "defect", when: (r) => r.cause === "tool_refused" },
  { rule: "D4", class: "defect", when: (r) => hasDenial(r, "internal_error") },
  { rule: "D5", class: "defect", when: (r) => r.kind === "leak_blocked" },
  { rule: "D6", class: "defect", when: (r) => r.kind === "crash_limit" },
  { rule: "D7", class: "defect", when: (r) => r.cause === "unknown" },
  {
    rule: "D8",
    class: "defect",
    when: (r, h, o) => r.cause === "model_output" && h.tasksWithSignature >= o.defectRepeatTasks,
  },
  { rule: "D9", class: "defect", when: (_r, h) => h.lessonExists && h.recordsAfterLesson >= 3 },
  {
    rule: "E1",
    class: "environment",
    when: (r) => r.cause === "auth" || r.cause === "billing",
  },
  { rule: "E2", class: "environment", when: (r) => r.cause === "transient" },
  {
    rule: "E3",
    class: "environment",
    when: (r) => r.kind === "limit" || r.kind === "merge_refused",
  },
  {
    rule: "G1",
    class: "guidance",
    when: (r) => r.kind === "tool_denied" && r.denied.some((d) => GUARD_RULE.test(d.ruleId)),
  },
  { rule: "G2", class: "guidance", when: (r) => r.kind === "verify_failed" },
  {
    rule: "G3",
    class: "guidance",
    when: (r) => r.kind === "changes_requested" || r.kind === "operator_rejected",
  },
  { rule: "G4", class: "guidance", when: (r) => r.result === "max_turns" },
  {
    rule: "G5",
    class: "guidance",
    when: (r, h) => r.cause === "model_output" && h.recordsInProduct >= 2,
  },
  // Milestone 6 design 3.5: a preview that did not start.
  { rule: "D10", class: "defect", when: (r) => previewCode(r, ["internal_error"]) },
  {
    rule: "E4",
    class: "environment",
    when: (r) =>
      previewCode(r, [
        "commit_missing",
        "worktree_failed",
        "install_failed",
        "no_free_port",
        "port_busy",
      ]),
  },
  {
    rule: "G6",
    class: "guidance",
    when: (r) =>
      previewCode(r, [
        "no_start_command",
        "seed_failed",
        "start_failed",
        "not_ready",
        "not_loopback",
        "secret_in_source",
      ]),
  },
];

/**
 * The class of a failure record and the rule that set it (design 5.2). Pure. Computed again when
 * the record is read, because D8, D9, and G5 depend on what happened since.
 */
export function classifyFailureRecord(
  record: ClassifyInput,
  history: FailureHistory = NO_FAILURE_HISTORY,
  options: { defectRepeatTasks?: number } = {},
): Classified {
  const o = { defectRepeatTasks: options.defectRepeatTasks ?? 3 };
  for (const row of CLASS_RULES) {
    if (row.when(record, history, o)) return { class: row.class, rule: row.rule };
  }
  return { class: "none", rule: "N1" };
}

/**
 * Whether a guidance record is worth an entry (design 5.2): its signature has `guidanceRepeat` or
 * more records in the product, it belongs to a step that failed, or a reviewer or the Operator
 * asked for the change. A single refused attempt the agent recovered from is not.
 */
export function failureWorthLearning(
  record: Pick<FailureRecord, "kind" | "class">,
  input: { recordsInProduct: number; stepFailed: boolean; guidanceRepeat: number },
): boolean {
  if (record.class !== "guidance") return false;
  if (record.kind === "changes_requested" || record.kind === "operator_rejected") return true;
  if (record.kind === "step_failed" || input.stepFailed) return true;
  return input.recordsInProduct >= input.guidanceRepeat;
}
