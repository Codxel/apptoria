import { createHash } from "node:crypto";
import {
  type AgentRunResult,
  blockingFindings,
  type CiReport,
  CiReportSchema,
  capturePageName,
  captureTargets,
  MAX_CAPTURES_PER_ROUND,
  NON_RETRYABLE,
  type Project,
  type ProjectVerifyConfig,
  type Review,
  type ReviewBundle,
  ReviewBundleSchema,
  type ReviewerKind,
  ReviewerKindSchema,
  ReviewSchema,
  reviewDelta,
  type ScreenshotCapture,
  type ScreenshotRecord,
  ScreenshotRecordSchema,
  type Spec,
  type SyncRecord,
  sameCaptureTargets,
  type Verdict,
  VerdictSchema,
  type Workspace,
} from "@apptoria/core";
import { guardFor, reviewerPolicy } from "@apptoria/hooks";
import {
  type MachineCall,
  type MachineResult,
  REVIEWER_MACHINES,
  type ReviewerOutput,
  type ReviewerScreenshots,
  reviewerCall,
} from "@apptoria/machines";
import {
  block,
  brainTools,
  budgetLimitNote,
  type Ctx,
  ensureWorkspace,
  event,
  finishStep,
  gate,
  moveTask,
  runStep,
} from "../context.js";
import { recordStepFailure } from "../failure-note.js";
import { taskBrainView } from "../learning/brain-view.js";
import { recordFailure } from "../learning/failures.js";
import { operatorDecisionViews } from "../operator.js";
import { projectMapFor } from "../project-map.js";
import { splitAllowance } from "../review/allowance.js";
import { buildReviewBundle, filterDiff, type HostDiff, shapeDiff } from "../review/bundle.js";
import { planReviewers } from "../review/rerun.js";
import { detectUi } from "../review/ui-detect.js";
import { requireRunState } from "../run-state.js";
import { syncRoundOf } from "../sync/carry.js";
import { discoverVerification } from "../verify/discover.js";
import { readSpec } from "./load.js";
import { paths } from "./paths.js";
import type { Outcome } from "./types.js";

/** Default parallel reviewer runs (4 means all at once). */
export const DEFAULT_PARALLEL_REVIEWS = 4;
/** Most screenshots kept per round (design 10, milestone 8 design item 1). */
export const MAX_SCREENSHOTS = MAX_CAPTURES_PER_ROUND;
/** How long the product UI may take to answer when `ui.readyTimeoutMs` is not set. */
export const DEFAULT_UI_READY_TIMEOUT_MS = 60_000;

type Denial = AgentRunResult["deniedToolCalls"][number];
type UiState = ReviewBundle["ui"];

/** Unit ids in build order: increments by number, then fix rounds by number. */
function unitOrder(id: string): [number, number] {
  const match = /^([IR])(\d+)$/.exec(id);
  if (!match) return [2, 0];
  return [match[1] === "I" ? 0 : 1, Number(match[2])];
}

/** The final CI report of every unit (its highest attempt), in build order. */
export async function finalCiReports(ctx: Ctx): Promise<CiReport[]> {
  const files = await ctx.d.runLog.list(ctx.ref, "03-verify/");
  const best = new Map<string, CiReport>();
  for (const path of files) {
    if (!/^03-verify\/[^/]+\/ci-report\.json$/.test(path)) continue;
    const parsed = CiReportSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, path));
    if (!parsed.success) continue;
    const current = best.get(parsed.data.incrementId);
    if (!current || parsed.data.attempt > current.attempt) {
      best.set(parsed.data.incrementId, parsed.data);
    }
  }
  return [...best.values()].sort((a, b) => {
    const [ka, na] = unitOrder(a.incrementId);
    const [kb, nb] = unitOrder(b.incrementId);
    return ka - kb || na - nb;
  });
}

export async function readBundle(ctx: Ctx, round: number): Promise<ReviewBundle | undefined> {
  const parsed = ReviewBundleSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.reviewBundle(round)),
  );
  return parsed.success ? parsed.data : undefined;
}

/** Valid reviews of a round on disk, by reviewer. */
export async function readReviews(
  ctx: Ctx,
  round: number,
): Promise<Partial<Record<ReviewerKind, Review>>> {
  const out: Partial<Record<ReviewerKind, Review>> = {};
  for (const kind of ReviewerKindSchema.options) {
    const parsed = ReviewSchema.safeParse(
      await ctx.d.runLog.readJson(ctx.ref, paths.review(round, kind)),
    );
    if (parsed.success && parsed.data.round === round && parsed.data.reviewer === kind) {
      out[kind] = parsed.data;
    }
  }
  return out;
}

export async function readVerdict(ctx: Ctx, round: number): Promise<Verdict | undefined> {
  const parsed = VerdictSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.verdict(round)),
  );
  return parsed.success ? parsed.data : undefined;
}

/**
 * Files changed between the previous round's head and this one. Empty in round 1; every changed
 * file when the previous bundle cannot be read (so UI reviewers rerun rather than carry).
 */
async function changedSinceLastReview(
  ctx: Ctx,
  ws: Workspace,
  round: number,
  diff: HostDiff,
): Promise<string[]> {
  if (round === 1) return [];
  const previous = await readBundle(ctx, round - 1);
  if (!previous) return diff.files.map((f) => f.path);
  return ctx.d.host.changedFiles(ws, previous.headSha);
}

function uiState(hasUi: boolean, reason: string, record: ScreenshotRecord | undefined): UiState {
  if (!hasUi) return { hasUi, reason, screenshots: "not_applicable" };
  if (!record) {
    return {
      hasUi,
      reason,
      screenshots: "skipped",
      screenshotsReason: "not_configured: brain/factory.json has no ui.start and ui.url",
    };
  }
  if (record.status === "captured" && record.shots.length > 0) {
    return { hasUi, reason, screenshots: "captured" };
  }
  const why =
    record.status === "captured"
      ? `no screenshot was captured${record.problems.length > 0 ? `: ${record.problems.join("; ")}` : ""}`
      : `${record.code ?? "error"}: ${record.reason ?? "skipped"}`;
  return { hasUi, reason, screenshots: "skipped", screenshotsReason: why };
}

/**
 * Screenshots of the round (design 8.4 step 4, milestone 8 design items 1 and 7): the plan's
 * `captures` when it has any, else `ui.pages`, else `/`. `capture.json` is reused only when it
 * was made for the same pages and the same head; otherwise the capturer runs when the change has
 * a UI, `ui.start` and `ui.url` are set, and the run log is on local disk. Returns undefined when
 * nothing was attempted.
 */
/** Skip codes of a capture that could not run (milestone 8 item 34). */
const CAPTURE_DEFECT_CODES: ReadonlySet<string> = new Set(["error", "start_failed"]);

async function screenshotsFor(
  ctx: Ctx,
  input: {
    round: number;
    ws: Workspace;
    headSha: string;
    hasUi: boolean;
    ui: ProjectVerifyConfig["ui"];
    captures: Spec["captures"];
  },
): Promise<ScreenshotRecord | undefined> {
  const { runLog } = ctx.d;
  const recordPath = paths.screenshotRecord(input.round);
  const targets = captureTargets(input.captures, input.ui?.pages);
  const existing = ScreenshotRecordSchema.safeParse(await runLog.readJson(ctx.ref, recordPath));
  if (
    existing.success &&
    existing.data.headSha === input.headSha &&
    sameCaptureTargets(existing.data.targets, targets)
  ) {
    return existing.data;
  }
  const ui = input.ui;
  if (!input.hasUi || ui?.start === undefined || ui.url === undefined) return undefined;
  const dir = await runLog.localDir(ctx.ref, paths.screenshots(input.round));
  if (dir === undefined) return undefined;

  let record: ScreenshotRecord;
  let capture: ScreenshotCapture;
  try {
    capture = await ctx.d.screenshots.capture({
      cwd: input.ws.path,
      start: ui.start,
      baseUrl: ui.url,
      pages: targets.map((t) => ({ name: t.name, path: t.path, viewports: t.viewports })),
      readyTimeoutMs: ui.readyTimeoutMs ?? DEFAULT_UI_READY_TIMEOUT_MS,
    });
  } catch (error) {
    capture = {
      status: "skipped",
      code: "error",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  const common = { headSha: input.headSha, targets };
  if (capture.status === "skipped") {
    record = {
      schemaVersion: 1,
      status: "skipped",
      reason: capture.reason,
      code: capture.code,
      shots: [],
      problems: [],
      missed: [],
      notes: [],
      ...common,
    };
    await event(ctx, {
      type: "notice",
      step: "review",
      note: `UI screenshots skipped: ${capture.reason}`,
    });
    // Milestone 8 item 34: a capture that could not run is the factory's failure, not the agent's.
    if (CAPTURE_DEFECT_CODES.has(capture.code)) {
      await recordFailure(ctx, {
        kind: "capture_failed",
        step: "review",
        code: "capture_failed",
        reason: `${capture.code}: ${capture.reason}`,
        summary: `The screenshot capture of review round ${input.round} could not run (${capture.code}): ${capture.reason}`,
      });
    }
  } else {
    const shots: ScreenshotRecord["shots"] = [];
    for (const shot of capture.shots.slice(0, MAX_SCREENSHOTS)) {
      const file = `${capturePageName(shot.page)}-${shot.viewport}.png`;
      await runLog.writeBytes(
        ctx.ref,
        `${paths.screenshots(input.round)}/${file}`,
        shot.png,
        "internal",
      );
      shots.push({
        file,
        page: shot.page,
        viewport: shot.viewport,
        url: shot.url,
        bytes: shot.png.byteLength,
        sha256: createHash("sha256").update(shot.png).digest("hex"),
      });
    }
    record = {
      schemaVersion: 1,
      status: "captured",
      shots,
      problems: capture.problems,
      missed: capture.missed ?? [],
      notes: capture.notes ?? [],
      ...(capture.baseUrl !== undefined ? { baseUrl: capture.baseUrl } : {}),
      ...common,
    };
    for (const note of record.notes) {
      await event(ctx, { type: "notice", step: "review", note: `UI screenshots: ${note}` });
    }
  }
  await runLog.writeJson(ctx.ref, recordPath, record, "internal");
  return record;
}

/** "not captured: reason" lines for the reviewers (design item 1). */
export function notCapturedLines(record: Pick<ScreenshotRecord, "missed">): string[] {
  return record.missed.map((m) => `${m.page} (${m.viewport}) ${m.url}: not captured: ${m.reason}`);
}

/**
 * The diff of the round (design 8.4 step 2). For the round after a sync that needed the builder
 * (milestone 7 design 6.7), only the files of the change whose content differs from the reviewed
 * head, with the scope of the bundle.
 */
export async function scopedDiff(
  ctx: Ctx,
  ws: Workspace,
  round: number,
): Promise<{ diff: HostDiff; scope?: NonNullable<ReviewBundle["scope"]>; sync?: SyncRecord }> {
  const diff = await ctx.d.host.diff(ws, ws.baseSha);
  const sync = await syncRoundOf(ctx, round - 1);
  if (!sync) return { diff };
  const kept = reviewDelta({
    files: diff.files.map((f) => f.path),
    changedSinceReviewed: await ctx.d.host.changedFiles(ws, sync.reviewedHeadSha),
  });
  return {
    diff: filterDiff(diff, new Set(kept)),
    scope: {
      kind: "since_reviewed",
      reviewedHeadSha: sync.reviewedHeadSha,
      reviewedRound: sync.reviewedRound,
      defaultSha: sync.defaultSha,
      unchangedFiles: diff.files.length - kept.length,
    },
    sync,
  };
}

/**
 * The round's bundle (design 8.4 steps 2 to 4): `input.json` is reused when it parses and has
 * this head; otherwise it is built from the host diff, written after `diff.patch`. The diff for
 * the prompt is always shaped again from the host, which gives the same text for the same head.
 */
async function prepareBundle(
  ctx: Ctx,
  input: { round: number; spec: Spec; project: Project; ws: Workspace; headSha: string },
): Promise<{ bundle: ReviewBundle; promptDiff: string; screenshots?: ReviewerScreenshots }> {
  const { runLog } = ctx.d;
  const { round, ws } = input;
  const scoped = await scopedDiff(ctx, ws, round);
  const diff = scoped.diff;
  let bundle = await readBundle(ctx, round);
  let promptDiff: string;
  if (bundle && bundle.headSha === input.headSha) {
    promptDiff = shapeDiff(diff).promptDiff;
  } else {
    const plan = await discoverVerification({
      host: ctx.d.host,
      project: input.project,
      workspace: ws,
      pathExists: ctx.d.pathExists,
    });
    const ui = detectUi({
      ...(plan.ui !== undefined ? { ui: plan.ui } : {}),
      changedPaths: diff.files.map((f) => f.path),
      criteria: input.spec.acceptanceCriteria,
    });
    const record = await screenshotsFor(ctx, {
      round,
      ws,
      headSha: input.headSha,
      hasUi: ui.hasUi,
      ui: plan.ui,
      captures: input.spec.captures,
    });
    const built = buildReviewBundle({
      taskId: ctx.task.id,
      round,
      baseSha: ws.baseSha,
      headSha: input.headSha,
      branch: ws.branch,
      diff,
      ci: await finalCiReports(ctx),
      changedSinceLastReview: scoped.scope
        ? diff.files.map((f) => f.path)
        : await changedSinceLastReview(ctx, ws, round, diff),
      ui: uiState(ui.hasUi, ui.reason, record),
      ...(scoped.scope ? { scope: scoped.scope } : {}),
    });
    await runLog.writeText(ctx.ref, paths.reviewDiff(round), built.patch, "internal");
    await runLog.writeJson(ctx.ref, paths.reviewBundle(round), built.bundle, "internal");
    bundle = built.bundle;
    promptDiff = built.promptDiff;
  }

  let screenshots: ReviewerScreenshots | undefined;
  if (bundle.ui.screenshots === "captured") {
    const record = ScreenshotRecordSchema.safeParse(
      await runLog.readJson(ctx.ref, paths.screenshotRecord(round)),
    );
    const dir = await runLog.localDir(ctx.ref, paths.screenshots(round));
    if (record.success && record.data.shots.length > 0 && dir !== undefined) {
      const missed = notCapturedLines(record.data);
      const byPage = new Map((record.data.targets ?? []).map((t) => [t.name, t.path]));
      const notes = input.spec.captures.flatMap((c) => {
        if (c.note === undefined) return [];
        const page = [...byPage.entries()].find(([, path]) => path === c.route)?.[0];
        return page !== undefined ? [{ page, route: c.route, note: c.note }] : [];
      });
      screenshots = {
        dir,
        shots: record.data.shots.map((s) => ({ file: s.file, page: s.page, viewport: s.viewport })),
        ...(missed.length > 0 ? { notCaptured: missed } : {}),
        ...(notes.length > 0 ? { notes } : {}),
      };
    }
  }
  return { bundle, promptDiff, ...(screenshots ? { screenshots } : {}) };
}

type Finished = {
  kind: ReviewerKind;
  call: MachineCall<ReviewerOutput>;
  result: MachineResult<ReviewerOutput>;
  denials: Denial[];
};

/**
 * Runs the pending reviewers (design 8.4 steps 6 to 8). Returns false when the task was blocked.
 * Persistence goes through one promise chain, so `cost.json` is never rewritten concurrently and
 * a finished review survives a crash of the others.
 */
async function runReviewers(
  ctx: Ctx,
  input: {
    round: number;
    spec: Spec;
    ws: Workspace;
    headSha: string;
    bundle: ReviewBundle;
    promptDiff: string;
    screenshots?: ReviewerScreenshots;
    pending: ReviewerKind[];
    previous: Partial<Record<ReviewerKind, Review>>;
  },
): Promise<boolean> {
  const { runLog } = ctx.d;
  const { round, ws } = input;
  // Milestone 8 item 15: the reviewers that will run reserve the sum of their reserves.
  const reserve = input.pending.map(() => "reviewer" as const);
  const allowed = await gate(ctx, "reviewing", { step: reserve });
  if (!allowed.ok) return false;
  const split = splitAllowance(
    input.pending.map((k) => REVIEWER_MACHINES[k]),
    ctx.d.config,
    allowed.remainingUsd,
  );
  if (!split.ok) {
    await block(
      ctx,
      "reviewing",
      await budgetLimitNote(ctx, "reviewing", reserve, { beforeStart: true }),
    );
    return false;
  }
  const allowanceOf = new Map(split.allowances.map((a) => [a.machine, a.allowanceUsd]));
  // Milestone 8 item 27: only project-layer entries in brain_search.
  const brain = brainTools(ctx, ws, { searchLayer: "project" });
  const snapshot = await taskBrainView(ctx, ws, "securityReviewer");
  const operatorDecisions = await operatorDecisionViews(ctx);
  const projectMap = await projectMapFor(ctx, ws);

  const persist = async (done: Finished, shots: ReviewerScreenshots | undefined) => {
    const folder = paths.reviewer(round, done.kind);
    await runLog.writeJson(
      ctx.ref,
      paths.reviewerInput(round, done.kind),
      {
        schemaVersion: 1,
        taskId: ctx.task.id,
        round,
        reviewer: done.kind,
        headSha: input.headSha,
        bundle: paths.reviewBundle(round),
        screenshots: shots ? shots.shots.map((s) => s.file) : [],
        previousFindings: (input.previous[done.kind]?.findings ?? []).map((f) => f.id),
      },
      "internal",
    );
    if (done.result.ok) {
      const review: Review = {
        schemaVersion: 1,
        taskId: ctx.task.id,
        reviewer: done.kind,
        round,
        headSha: input.headSha,
        status: "completed",
        evidence: shots ? "diff_and_screenshots" : "diff",
        decidedBy: "model",
        summary: done.result.output.summary,
        findings: done.result.output.findings,
      };
      await runLog.writeJson(ctx.ref, paths.review(round, done.kind), review, "internal");
    }
    await finishStep(ctx, folder, done.call, done.result);
  };

  const failures: Finished[] = [];
  let stop = false;
  let chain: Promise<void> = Promise.resolve();
  let persistError: unknown;
  const runOne = async (kind: ReviewerKind) => {
    const visual = kind === "ui" || kind === "ux";
    const shots = visual ? input.screenshots : undefined;
    const policy = reviewerPolicy({
      worktree: ws.path,
      ...(shots ? { screenshotsDir: shots.dir } : {}),
      mcpTools: brain.mcpTools,
    });
    const call = reviewerCall({
      kind,
      task: ctx.task,
      spec: input.spec,
      bundle: input.bundle,
      diff: input.promptDiff,
      brain: snapshot,
      previousFindings: input.previous[kind]?.findings ?? [],
      ...(shots ? { screenshots: shots } : {}),
      ...(operatorDecisions.length > 0 ? { operatorDecisions } : {}),
      ...(projectMap !== undefined ? { projectMap } : {}),
      cwd: ws.path,
      tools: [...policy.tools],
      guard: guardFor(policy),
      toolServers: brain.toolServers,
    });
    const { result, denials } = await runStep(ctx, call, {
      folder: paths.reviewer(round, kind),
      remainingUsd: allowanceOf.get(call.machine) ?? 0,
    });
    const done: Finished = { kind, call, result, denials };
    if (!result.ok) {
      failures.push(done);
      // Queued reviewers are not started after a failure a retry cannot fix (design 8.4 step 8).
      if (NON_RETRYABLE.has(result.cause)) stop = true;
    }
    chain = chain
      .then(() => persist(done, shots))
      .catch((error: unknown) => {
        persistError ??= error;
      });
  };

  const queue = [...input.pending];
  const limit = Math.max(1, ctx.d.config.limits.maxParallelReviews ?? DEFAULT_PARALLEL_REVIEWS);
  const worker = async () => {
    while (!stop) {
      const kind = queue.shift();
      if (kind === undefined) return;
      await runOne(kind);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, worker));
  await chain;
  if (persistError !== undefined) throw persistError;

  const failed = input.pending
    .map((kind) => failures.find((f) => f.kind === kind))
    .find((f) => f !== undefined);
  if (failed && !failed.result.ok) {
    const note =
      failed.result.reason === "budget_exceeded"
        ? await budgetLimitNote(ctx, "reviewing", reserve)
        : await recordStepFailure(
            ctx,
            `Review step failed: ${failed.call.machine}`,
            failed.call,
            failed.result,
            failed.denials,
          );
    await block(ctx, "reviewing", note);
    return false;
  }
  return true;
}

/** reviewing (milestone 2 design 8.4): four reviewers with a clean context, then approving. */
export async function handleReviewing(ctx: Ctx): Promise<Outcome> {
  const { runLog } = ctx.d;
  const state = await requireRunState(runLog, ctx.ref);
  const round = state.reviewRound ?? 1;
  const spec = await readSpec(ctx);
  const { project, ws } = await ensureWorkspace(ctx);
  const head = await ctx.d.host.head(ws);
  const prepared = await prepareBundle(ctx, { round, spec, project, ws, headSha: head.sha });

  // Milestone 7 design 6.7 step 5: after a sync, the previous reviews are those of the reviewed
  // round; the sync round has none.
  const sync = round > 1 ? await syncRoundOf(ctx, round - 1) : undefined;
  const previousRound = sync ? sync.reviewedRound : round - 1;
  const previous = round > 1 ? await readReviews(ctx, previousRound) : {};
  const previousVerdict = round > 1 ? await readVerdict(ctx, previousRound) : undefined;
  const plans = planReviewers({
    taskId: ctx.task.id,
    round,
    headSha: head.sha,
    hasUi: prepared.bundle.ui.hasUi,
    existing: await readReviews(ctx, round),
    previous,
    ...(previousVerdict ? { previousVerdict } : {}),
    changedSinceLastReview: prepared.bundle.changedSinceLastReview,
  });
  for (const plan of plans) {
    if (plan.action === "skip" || plan.action === "carry") {
      await runLog.writeJson(ctx.ref, paths.review(round, plan.kind), plan.review, "internal");
    }
  }
  const pending = plans.filter((p) => p.action === "run").map((p) => p.kind);
  const carried = plans.filter((p) => p.action === "carry").map((p) => p.kind);
  const reused = plans.filter((p) => p.action === "reuse").map((p) => p.kind);
  if (carried.length > 0 || reused.length > 0) {
    // Milestone 8 items 16 and 17: what this round does not pay for again.
    await event(ctx, {
      type: "notice",
      step: "review",
      note: `Review round ${round}: ${[
        pending.length > 0 ? `runs ${pending.join(", ")}` : "",
        carried.length > 0
          ? `carries ${carried.join(", ")} forward (nothing in scope changed)`
          : "",
        reused.length > 0 ? `reuses the finished ${reused.join(", ")}` : "",
      ]
        .filter((w) => w !== "")
        .join("; ")}`,
      data: { run: pending, carried, reused },
    });
  }
  if (pending.length > 0) {
    const ran = await runReviewers(ctx, {
      round,
      spec,
      ws,
      headSha: head.sha,
      bundle: prepared.bundle,
      promptDiff: prepared.promptDiff,
      ...(prepared.screenshots ? { screenshots: prepared.screenshots } : {}),
      pending,
      previous,
    });
    if (!ran) return "park";
  }

  const reviews = await readReviews(ctx, round);
  const all = ReviewerKindSchema.options.map((kind) => reviews[kind]);
  const ready = all.filter((r): r is Review => r !== undefined && r.headSha === head.sha);
  if (ready.length !== all.length) {
    throw new Error(`${ctx.task.id}: reviews of round ${round} are incomplete after the run`);
  }
  const blocking = blockingFindings(ready).length;
  const total = ready.reduce((sum, r) => sum + r.findings.length, 0);
  await moveTask(
    ctx,
    "reviewing",
    "approving",
    `${ready.length} reviews ready (round ${round}): ${blocking} blocking, ${total} findings`,
  );
  return "continue";
}
