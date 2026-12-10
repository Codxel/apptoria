import {
  defaultPreviewConfig,
  type Language,
  type PreviewConfig,
  PreviewConfigSchema,
  type ProductPreviewDefault,
  type Project,
  ProjectVerifyConfigSchema,
  previewSettings,
  resolvePreviewConfig,
  resolveTaskBudget,
  type Task,
  type TaskKind,
  type TaskPriority,
  type TaskRecord,
  type TaskSource,
} from "@apptoria/core";
import { guardFor, noToolsPolicy } from "@apptoria/hooks";
import { normalizerCall, runMachine } from "@apptoria/machines";
import { writeCost } from "../budget.js";
import { type Ctx, event, type Resolved, refOf, spendHook, writeStepMetas } from "../context.js";
import { initialRunState, writeRunState } from "../run-state.js";

export type CreateTaskInput = {
  text: string;
  project: Project;
  kind?: TaskKind;
  language?: Language;
  budgetUsd?: number;
  /** Order in the runner's queue (design 6.1). Default normal. */
  priority?: TaskPriority;
  /** Defaults to the Operator. */
  requestedBy?: string;
  /** `false` turns automatic merge off for this task (`run.json autoMerge`, milestone 4 3.5). */
  autoMerge?: boolean;
  /** Where the request came from (milestone 5 design 10). Default `manual`. */
  source?: TaskSource;
  /** The external item, stored in `intake/input.json`. The URL is internal. */
  external?: { id: string; url?: string };
  /**
   * `apptoria task --previews` (milestone 6 design 3.6). Without it the product's `preview.mode`
   * in `brain/factory.json` at the default branch tip, else the default of the kind.
   */
  previews?: PreviewConfig;
};

/** The `preview` mode of the product's `brain/factory.json` at the default branch tip, or none. */
async function productPreviewDefault(
  d: Resolved,
  project: Project,
): Promise<ProductPreviewDefault | undefined> {
  try {
    const { headSha } = await d.host.inspect(project);
    const text = await d.host.readFileAt(project, headSha, "brain/factory.json");
    if (text === undefined) return undefined;
    const parsed = ProjectVerifyConfigSchema.safeParse(JSON.parse(text));
    const preview = parsed.success ? parsed.data.preview : undefined;
    if (!preview?.mode) return undefined;
    return { mode: preview.mode, ...(preview.n !== undefined ? { n: preview.n } : {}) };
  } catch {
    return undefined;
  }
}

const TITLE_MAX = 80;

export function fallbackTitle(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.slice(0, TITLE_MAX).trim() || "Untitled task";
}

/**
 * Intake (design 5.2): normalizer on the raw text, deterministic fallback when it fails twice,
 * then the task, `task.json`, `intake/*`, the initial `run.json`, and `cost.json`. Never blocks.
 */
export async function createTaskImpl(d: Resolved, input: CreateTaskInput): Promise<TaskRecord> {
  const text = input.text.trim();
  if (text === "") throw new Error("The task text is empty");
  if (input.kind === "brain") {
    throw new Error(
      "Tasks of kind brain are not supported: edit the product's brain/ folder by hand and commit it",
    );
  }
  if (input.project.tenantId !== d.env.tenantId) {
    throw new Error(
      `Project ${input.project.projectId} belongs to tenant ${input.project.tenantId}, not ${d.env.tenantId}`,
    );
  }
  if (input.budgetUsd !== undefined && !(input.budgetUsd > 0)) {
    throw new Error("The task budget must be a positive number of USD");
  }
  const previewFlag = input.previews ? PreviewConfigSchema.parse(input.previews) : undefined;
  const requestedBy = input.requestedBy ?? d.env.operator;
  const source: TaskSource = input.source ?? "manual";
  const startedAt = d.now();

  // The task id does not exist yet: the normalizer runs under a provisional task.
  const provisionalKind: TaskKind = input.kind ?? "feature";
  const provisionalBudget = resolveTaskBudget(d.config, provisionalKind, input.budgetUsd).usd;
  const provisional: Task = {
    id: "T-0000",
    tenantId: input.project.tenantId,
    projectId: input.project.projectId,
    source,
    kind: provisionalKind,
    title: fallbackTitle(text),
    description: text,
    attachments: [],
    priority: "normal",
    requestedBy,
    budgetUsd: provisionalBudget,
    previews: defaultPreviewConfig(provisionalKind, previewSettings(d.config).defaultMode),
    language: input.language ?? "en",
    createdAt: startedAt.toISOString(),
  };
  const call = normalizerCall({
    text,
    cwd: input.project.location,
    guard: guardFor(noToolsPolicy()),
  });
  const result = await runMachine(
    {
      runner: d.agents,
      config: d.config,
      task: provisional,
      remainingBudgetUsd: provisionalBudget,
      now: d.now,
    },
    call,
  );
  const normalized = result.ok ? result.output : undefined;
  const kind: TaskKind = input.kind ?? normalized?.kind ?? "feature";
  const language: Language = input.language ?? normalized?.language ?? "en";
  // Milestone 8 item 23: the budget follows the kind the normalizer settled on.
  const budget = resolveTaskBudget(d.config, kind, input.budgetUsd);
  const budgetUsd = budget.usd;

  const record = await d.store.create({
    tenantId: input.project.tenantId,
    projectId: input.project.projectId,
    source,
    kind,
    title: normalized?.title ?? fallbackTitle(text),
    description: normalized?.description ?? text,
    attachments: [],
    priority: input.priority ?? "normal",
    requestedBy,
    budgetUsd,
    previews: resolvePreviewConfig(
      previewFlag,
      previewFlag ? undefined : await productPreviewDefault(d, input.project),
      kind,
      previewSettings(d.config).defaultMode,
    ),
    language,
  });
  const task = record.task;
  const ref = refOf(task);
  const ctx: Ctx = { d, task, ref };

  await d.runLog.writeJson(ref, "task.json", task, "internal");
  await d.runLog.writeJson(
    ref,
    "intake/input.json",
    {
      schemaVersion: 1,
      taskId: task.id,
      text,
      kind: input.kind ?? null,
      language: input.language ?? null,
      budgetUsd,
      budgetSource: budget.source,
      requestedBy,
      source,
      ...(input.external
        ? {
            external: {
              id: input.external.id,
              ...(input.external.url !== undefined ? { url: input.external.url } : {}),
            },
          }
        : {}),
    },
    "internal",
  );
  await d.runLog.writeJson(
    ref,
    "intake/output.json",
    {
      schemaVersion: 1,
      taskId: task.id,
      normalized: normalized ?? null,
      fallback: !normalized,
      ...(result.ok ? {} : { errors: result.errors }),
      task: { title: task.title, kind: task.kind, language: task.language },
    },
    "internal",
  );
  await writeStepMetas(
    d.runLog,
    ref,
    "intake",
    result.metas.map((m) => ({ ...m, taskId: task.id })),
    spendHook(ctx),
  );
  await writeRunState(d.runLog, ref, {
    ...initialRunState(task),
    ...(input.autoMerge === false ? { autoMerge: false } : {}),
  });
  await writeCost(d.runLog, ref, task);
  await event(ctx, { type: "transition", from: null, to: "queued", note: "task created" });
  await event(ctx, {
    type: "step_finished",
    step: "normalize",
    machine: "normalizer",
    costUsd: result.costUsd,
    note: result.ok ? "success" : `fallback: ${result.reason}`,
  });
  return record;
}
