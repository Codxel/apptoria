import { z } from "zod";
import { LanguageSchema } from "./analysis.js";
import { TASK_ID_PATTERN } from "./ids.js";

/** Every state a task can be in. See docs/task-lifecycle.md. */
export const TASK_STATES = [
  "queued",
  "analyzing",
  "awaiting_answers",
  "plan_ready",
  "plan_review",
  /** Milestone 7: the plan is approved and waits for files another task holds; no handler. */
  "awaiting_turn",
  "building",
  "verifying",
  "previewing",
  "reviewing",
  "approving",
  "risk",
  "human_review",
  "automerge",
  "merged",
  "learning",
  "done",
  "blocked",
  "cancelled",
] as const;
export const TaskStateSchema = z.enum(TASK_STATES);
export type TaskState = z.infer<typeof TaskStateSchema>;

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set(["done", "cancelled"]);

/** States that wait on a human and take no factory capacity. */
export const WAITING_STATES: ReadonlySet<TaskState> = new Set([
  "awaiting_answers",
  "plan_review",
  "human_review",
  "blocked",
]);

export const TaskSourceSchema = z.enum([
  "manual",
  "github_issue",
  "sentry",
  "brain",
  "preview_feedback",
]);
export const TaskKindSchema = z.enum(["feature", "bugfix", "chore", "new_project", "brain"]);
export const TaskPrioritySchema = z.enum(["low", "normal", "urgent"]);

/** Preview frequency chosen by the requester. See docs/previews.md. */
export const PreviewConfigSchema = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("off") }),
  /** Milestone 8 item 35 (decision 0029): by plan size, only when the task changes UI. */
  z.object({ mode: z.literal("auto") }),
  z.object({ mode: z.literal("per_milestone") }),
  z.object({ mode: z.literal("every_n_tasks"), n: z.number().int().min(1) }),
  z.object({ mode: z.literal("daily") }),
  z.object({ mode: z.literal("on_demand") }),
]);
export type PreviewConfig = z.infer<typeof PreviewConfigSchema>;

/** Every preview mode, in the order help texts list them. */
export const PREVIEW_MODES = [
  "auto",
  "off",
  "per_milestone",
  "every_n_tasks",
  "daily",
  "on_demand",
] as const satisfies readonly PreviewConfig["mode"][];

/**
 * The factory's default preview mode (`previews.defaultMode` in the config): a mode without a
 * count, or `by_kind` for the milestone 6 rule (`per_milestone` for new projects, `off` for
 * everything else).
 */
export const PREVIEW_DEFAULT_MODES = [
  "auto",
  "off",
  "per_milestone",
  "daily",
  "on_demand",
  "by_kind",
] as const;
export type PreviewDefaultMode = (typeof PREVIEW_DEFAULT_MODES)[number];

/**
 * Default previews (milestone 8 item 35, decision 0029): `auto` for every task kind. A factory
 * config may choose another default; `by_kind` keeps the milestone 6 rule.
 */
export function defaultPreviewConfig(
  kind: TaskKind,
  defaultMode: PreviewDefaultMode = "auto",
): PreviewConfig {
  if (defaultMode === "by_kind") {
    return kind === "new_project" ? { mode: "per_milestone" } : { mode: "off" };
  }
  return { mode: defaultMode };
}

/** The product default of `brain/factory.json` (`preview.mode` and `preview.n`). */
export type ProductPreviewDefault = {
  mode?: PreviewConfig["mode"];
  n?: number;
};

/**
 * Pure (milestone 6 design 3.6). The `--previews` flag, else the product's `preview.mode`, else
 * `defaultPreviewConfig(kind, defaultMode)`. Throws when `every_n_tasks` has no `n`.
 */
export function resolvePreviewConfig(
  flag: PreviewConfig | undefined,
  product: ProductPreviewDefault | undefined,
  kind: TaskKind,
  defaultMode?: PreviewDefaultMode,
): PreviewConfig {
  if (flag) return PreviewConfigSchema.parse(flag);
  if (product?.mode) {
    const parsed = PreviewConfigSchema.safeParse(
      product.mode === "every_n_tasks"
        ? { mode: product.mode, n: product.n }
        : { mode: product.mode },
    );
    if (!parsed.success)
      throw new Error("previews mode every_n_tasks needs n (a whole number, 1 or more)");
    return parsed.data;
  }
  return defaultPreviewConfig(kind, defaultMode);
}

export const TaskSchema = z.object({
  id: z.string().regex(TASK_ID_PATTERN),
  tenantId: z.string().min(1),
  projectId: z.string().min(1),
  source: TaskSourceSchema,
  kind: TaskKindSchema,
  title: z.string().min(1).max(200),
  description: z.string(),
  attachments: z.array(z.string()),
  priority: TaskPrioritySchema,
  requestedBy: z.string().min(1),
  budgetUsd: z.number().positive(),
  previews: PreviewConfigSchema,
  /** Language of the requester, for questionnaires and client plans. */
  language: LanguageSchema.default("en"),
  createdAt: z.iso.datetime(),
  /**
   * Milestone 8 item 32: the plan goal, set when an approved plan's goal differs from `title`.
   * `status`, `review`, and notifications show it; `title`, the branch name, and the audit log
   * keep the original.
   */
  displayTitle: z.string().min(1).max(200).optional(),
});
export type Task = z.infer<typeof TaskSchema>;

/** The title to show (milestone 8 item 32): the plan goal once approved, else the title. */
export function shownTitle(task: Pick<Task, "title" | "displayTitle">): string {
  return task.displayTitle ?? task.title;
}

/**
 * Pure (milestone 8 item 32). The display title an approved plan gives a task: the first clause
 * of its goal, at most 90 characters, or undefined when it is empty or the same as the title (ignoring
 * case, spaces, and a final period).
 */
export function planDisplayTitle(title: string, goal: string): string | undefined {
  const trimmed = goal.replace(/\s+/g, " ").trim();
  if (trimmed === "") return undefined;
  // A goal is often a long sentence: the title is its first clause, at most 90 characters.
  const clause = (/^(.{12,}?)(?:[:;]|\.\s|\s\(|$)/.exec(trimmed)?.[1] ?? trimmed).trim();
  const words = clause.length > 90 ? clause.slice(0, 88).replace(/\s+\S*$/, "") : clause;
  const cut = words.length < clause.length ? `${words}...` : words;
  const key = (text: string) => text.replace(/\s+/g, " ").trim().replace(/\.$/, "").toLowerCase();
  return key(cut) === key(title) ? undefined : cut;
}
export type TaskKind = z.infer<typeof TaskKindSchema>;
export type TaskSource = z.infer<typeof TaskSourceSchema>;
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;

/** Who continues a task: the Operator's terminal or the background runner (design 3.1). */
export const TaskDispatchSchema = z.enum(["manual", "runner"]);
export type TaskDispatch = z.infer<typeof TaskDispatchSchema>;

/** A task plus where it is in its lifecycle. */
export const TaskRecordSchema = z.object({
  task: TaskSchema,
  state: TaskStateSchema,
  updatedAt: z.iso.datetime(),
  /** Why the task is blocked or what it waits for, shown in `apptoria status`. */
  note: z.string().optional(),
  /** Who continues the task: the Operator's terminal (`manual`) or the background runner. */
  dispatch: TaskDispatchSchema.optional(),
  /** The runner skips the task until this time. */
  notBefore: z.iso.datetime().optional(),
  /** Why `notBefore` is set, shown in `apptoria status`. */
  waitReason: z.string().optional(),
});
export type TaskRecord = z.infer<typeof TaskRecordSchema>;
