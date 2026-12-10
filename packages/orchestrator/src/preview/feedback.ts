import {
  type Analysis,
  type ApprovalReason,
  feedbackPlanReasons,
  PlanApprovalSchema,
  type PreviewFeedbackEntry,
  type PreviewFeedbackFile,
  PreviewFeedbackFileSchema,
  PreviewSchema,
  previewSettings,
  type RunState,
  renderFeedbackForAnalysis,
  type Spec,
  SpecSchema,
  specScopeChanged,
  type TaskState,
  TERMINAL_STATES,
  TurnStartSchema,
} from "@apptoria/core";
import { planApprovalReasons } from "../approval-rules.js";
import { type Ctx, moveTask, type Resolved } from "../context.js";
import { paths } from "../handlers/paths.js";
import type { Outcome } from "../handlers/types.js";
import type { BuildUnit } from "../handlers/unit.js";
import { readRunState, without, writeRunState } from "../run-state.js";
import { adjustForFeedback } from "./adjust.js";

/** One feedback entry that the analysis has not taken yet. */
export type PendingFeedbackEntry = {
  /** `P2/F1`. */
  ref: string;
  previewId: string;
  entry: PreviewFeedbackEntry;
};

/** What `addFeedback` did (milestone 6 design 9.1, `apptoria preview --feedback`). */
export type AddFeedbackResult =
  | {
      status: "recorded";
      previewId: string;
      entryId: string;
      /** `P2/F1`. */
      ref: string;
      state: TaskState;
      /**
       * When the entry is used: `next_increment` when an increment is still to be verified
       * (`nextIncrementId` names it when the task is building it), `past_last` after the last
       * increment was verified (design 9.5).
       */
      when: "next_increment" | "past_last";
      nextIncrementId?: string;
    }
  | { status: "refused"; reason: "finished" | "no_preview"; state: TaskState };

export type AddFeedbackInput = {
  text: string;
  by: string;
  /** Default: the newest preview of the task that is not removed. */
  previewId?: string;
  role?: PreviewFeedbackEntry["role"];
};

const previewNumber = (id: string) => Number(id.replace(/^\D+/, ""));

async function readFeedbackFile(
  runLog: Resolved["runLog"],
  ref: { tenantId: string; taskId: string },
  previewId: string,
): Promise<PreviewFeedbackFile | undefined> {
  return PreviewFeedbackFileSchema.safeParse(
    await runLog.readJson(ref, paths.previewFeedback(previewId)),
  ).data;
}

/**
 * Records one feedback entry (design 9.1), without the task lock: the CLI is the only writer of
 * `feedback.json`. Any preview status but `removed` takes feedback; a finished task is refused.
 */
export async function addFeedback(
  d: Resolved,
  ref: { tenantId: string; taskId: string },
  input: AddFeedbackInput,
): Promise<AddFeedbackResult> {
  const text = input.text.trim();
  if (text === "") throw new Error("The feedback text is empty");
  if (text.length > 4000) throw new Error("The feedback text is over 4,000 characters");
  const record = await d.store.get(ref.tenantId, ref.taskId);
  if (!record) throw new Error(`Task ${ref.taskId} not found`);
  if (TERMINAL_STATES.has(record.state)) {
    return { status: "refused", reason: "finished", state: record.state };
  }
  const rows = (await d.previews?.list(ref.tenantId, { taskId: ref.taskId })) ?? [];
  const open = rows.filter((r) => r.status !== "removed");
  const target = input.previewId
    ? open.find((r) => r.previewId === input.previewId)
    : open.sort((a, b) => previewNumber(b.previewId) - previewNumber(a.previewId))[0];
  if (!target) return { status: "refused", reason: "no_preview", state: record.state };

  const file: PreviewFeedbackFile = (await readFeedbackFile(d.runLog, ref, target.previewId)) ?? {
    schemaVersion: 1,
    taskId: ref.taskId,
    previewId: target.previewId,
    entries: [],
  };
  const next = Math.max(0, ...file.entries.map((e) => previewNumber(e.id))) + 1;
  const entryId = `F${next}`;
  const updated = PreviewFeedbackFileSchema.parse({
    ...file,
    entries: [
      ...file.entries,
      {
        id: entryId,
        at: d.now().toISOString(),
        by: input.by,
        role: input.role ?? "operator",
        text,
      },
    ],
  });
  await d.runLog.writeJson(ref, paths.previewFeedback(target.previewId), updated, "internal");

  const state = await readRunState(d.runLog, ref);
  const spec = SpecSchema.safeParse(await d.runLog.readJson(ref, paths.spec)).data;
  const past = state?.reviewRound !== undefined;
  const building = record.state === "building" || record.state === "verifying";
  const nextIncrementId =
    building && state && spec ? spec.increments[state.incrementIndex]?.id : undefined;
  return {
    status: "recorded",
    previewId: target.previewId,
    entryId,
    ref: `${target.previewId}/${entryId}`,
    state: record.state,
    when: past ? "past_last" : "next_increment",
    ...(nextIncrementId ? { nextIncrementId } : {}),
  };
}

/**
 * Every feedback entry of the task that `run.json` `consumedFeedback` does not list, oldest
 * first (design 9.2).
 */
export async function pendingFeedback(
  ctx: Pick<Ctx, "d" | "ref">,
  state?: RunState,
): Promise<PendingFeedbackEntry[]> {
  const run = state ?? (await readRunState(ctx.d.runLog, ctx.ref));
  const consumed = new Set(run?.consumedFeedback ?? []);
  const files = (await ctx.d.runLog.list(ctx.ref, paths.previewsFolder)).filter((p) =>
    /^previews\/P\d+\/feedback\.json$/.test(p),
  );
  const out: PendingFeedbackEntry[] = [];
  for (const path of files) {
    const previewId = path.split("/")[1] as string;
    const file = await readFeedbackFile(ctx.d.runLog, ctx.ref, previewId);
    for (const entry of file?.entries ?? []) {
      const ref = `${previewId}/${entry.id}`;
      if (!consumed.has(ref)) out.push({ ref, previewId, entry });
    }
  }
  return out.sort(
    (a, b) =>
      a.entry.at.localeCompare(b.entry.at) ||
      previewNumber(a.previewId) - previewNumber(b.previewId) ||
      previewNumber(a.entry.id) - previewNumber(b.entry.id),
  );
}

/** The newest `01-spec/spec.v<N>.json` copied before feedback replaced the spec, with N. */
export async function specBeforeFeedback(
  ctx: Pick<Ctx, "d" | "ref">,
): Promise<{ version: number; spec: Spec } | undefined> {
  const versions = (await ctx.d.runLog.list(ctx.ref, paths.specFolder))
    .map((p) => /^01-spec\/spec\.v(\d+)\.json$/.exec(p)?.[1])
    .filter((v): v is string => v !== undefined)
    .map(Number)
    .sort((a, b) => b - a);
  for (const version of versions) {
    const spec = SpecSchema.safeParse(
      await ctx.d.runLog.readJson(ctx.ref, paths.specVersion(version)),
    );
    if (spec.success) return { version, spec: spec.data };
  }
  return undefined;
}

/**
 * The increments a feedback round keeps and their criteria (design 9.3), for the plan prompt and
 * `validatePlan`. Undefined without `feedbackResume`.
 */
export async function frozenIncrements(
  ctx: Pick<Ctx, "d" | "ref">,
  state: RunState,
): Promise<{ increments: Spec["increments"]; criteria: Spec["acceptanceCriteria"] } | undefined> {
  if (!state.feedbackResume) return undefined;
  const before = await specBeforeFeedback(ctx);
  if (!before) return undefined;
  const increments = before.spec.increments.slice(0, state.feedbackResume.builtCount);
  const ids = new Set(increments.flatMap((i) => i.criteria));
  return {
    increments,
    criteria: before.spec.acceptanceCriteria.filter((c) => ids.has(c.id)),
  };
}

/**
 * Sends waiting feedback to the analysis as "keep refining" input (design 9.2), under the task
 * lock: the spec of this plan version is kept as `spec.v<N>.json`, the run state records what was
 * taken and how many increments are built, and the task moves to `analyzing`.
 */
export async function sendFeedbackToAnalysis(
  ctx: Ctx,
  from: Extract<TaskState, "verifying" | "previewing">,
  input: {
    state: RunState;
    spec: Spec;
    unit: Extract<BuildUnit, { kind: "increment" }>;
    pending: PendingFeedbackEntry[];
  },
): Promise<Outcome> {
  const { state, spec, unit } = input;
  const settings = previewSettings(ctx.d.config);
  const taken = input.pending.slice(0, settings.maxFeedbackPerBoundary);
  const refs = taken.map((t) => t.ref);

  const copy = paths.specVersion(state.planVersion);
  if ((await ctx.d.runLog.readJson(ctx.ref, copy)) === undefined) {
    await ctx.d.runLog.writeJson(ctx.ref, copy, spec, "internal");
  }
  const previews: { id: string; incrementId: string; incrementTitle: string }[] = [];
  for (const previewId of new Set(taken.map((t) => t.previewId))) {
    const preview = PreviewSchema.safeParse(
      await ctx.d.runLog.readJson(ctx.ref, paths.preview(previewId)),
    ).data;
    if (preview) {
      previews.push({
        id: preview.id,
        incrementId: preview.incrementId,
        incrementTitle: preview.incrementTitle,
      });
    }
  }
  const builtCount = unit.index + 1;
  const feedback = renderFeedbackForAnalysis(
    taken.map((t) => ({ previewId: t.previewId, text: t.entry.text })),
    previews,
    spec,
    builtCount,
  );
  // Milestone 8 item 20: a bounded adjust first; the full plan step only when it cannot do it.
  const adjusted = await adjustForFeedback(ctx, from, { state, spec, builtCount, refs, feedback });
  if (adjusted.kind === "done") return adjusted.outcome;
  if (adjusted.kind === "park") return "park";
  await writeRunState(ctx.d.runLog, ctx.ref, {
    ...without(state, "lastCiFailure"),
    pendingFeedback: feedback,
    feedbackResume: { builtCount },
    consumedFeedback: [...(state.consumedFeedback ?? []), ...refs],
    attempt: 1,
  });
  return moveToAnalysis(ctx, from, state.round + 1, refs);
}

/** The move and the notice of design 9.2 step 4. */
export async function moveToAnalysis(
  ctx: Ctx,
  from: Extract<TaskState, "verifying" | "previewing">,
  round: number,
  refs: readonly string[],
): Promise<Outcome> {
  const list = refs.length > 0 ? refs.join(", ") : "on a preview";
  await moveTask(ctx, from, "analyzing", `Feedback ${list} on a preview: keep refining`);
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `Feedback ${list} goes into the analysis (round ${round}). The plan is updated; you are asked only if the scope changes.`,
  });
  return "continue";
}

/**
 * Whether the current plan was made again at build start because the old one no longer fit the
 * default branch (milestone 7 design 5.6): `turn.json` of an older plan version lists reasons.
 */
async function replanPending(ctx: Ctx, state: RunState): Promise<boolean> {
  if ((state.replanCount ?? 0) === 0) return false;
  const turn = TurnStartSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, paths.turn));
  return turn.success && turn.data.invalid.length > 0 && turn.data.planVersion < state.planVersion;
}

/**
 * Why a plan needs approval (design 9.3): `planApprovalReasons`, or, for a plan updated by
 * feedback, the reasons the last approval did not cover plus `feedback_changes_scope` when the
 * scope changed. `currentPlan` and the plan step both use it.
 */
export async function planReasons(
  ctx: Ctx,
  state: RunState,
  analysis: Pick<Analysis, "points">,
  spec: Spec,
): Promise<ApprovalReason[]> {
  const base = planApprovalReasons(ctx.task, analysis, spec, ctx.d.env.operator);
  // Milestone 7 design 5.6 step 6: a plan made again because the default branch changed passes
  // the same rules as a plan updated by feedback, with no increment built.
  const replan = !state.feedbackResume && (await replanPending(ctx, state));
  if (!state.feedbackResume && !replan) return base;
  const builtCount = state.feedbackResume?.builtCount ?? 0;
  const before = await specBeforeFeedback(ctx);
  // Approvals of the plan the feedback was given on, or earlier: not of the updated plan.
  const text = (await ctx.d.runLog.readText(ctx.ref, paths.approvals)) ?? "";
  let approvedBefore: ApprovalReason[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === "") continue;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch {
      continue;
    }
    const parsed = PlanApprovalSchema.safeParse(json);
    if (!parsed.success) continue;
    const a = parsed.data;
    if (before && a.planVersion > before.version) continue;
    if (a.decision === "approved" || a.decision === "auto") approvedBefore = a.reasons;
  }
  const scopeChanged = before ? specScopeChanged(before.spec, spec, builtCount) : true;
  return feedbackPlanReasons({ base, approvedBefore, scopeChanged });
}
