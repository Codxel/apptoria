import { join } from "node:path";
import { LocalUrlOpener } from "@apptoria/adapters";
import {
  PREVIEW_ID_PATTERN,
  PREVIEW_URL_PATTERN,
  type PreviewRow,
  previewSettings,
  RunStateSchema,
  SpecSchema,
  type TaskRecord,
  type TaskRef,
  type UrlOpener,
} from "@apptoria/core";
import type { Composed } from "./compose.js";
import { commandPrefix, previewHints } from "./hints.js";
import type { Io } from "./io.js";
import {
  byPreviewNumber,
  countsText,
  effectiveStatus,
  feedbackLine,
  feedbackState,
  incrementTitle,
  isServed,
  previewLine,
  previewModeText,
} from "./preview-view.js";
import { isRunnerDead } from "./runner-process.js";
import { EXIT, parse, readUserFile, requireTaskId, setup, UsageError } from "./task-command.js";

const USAGE =
  'apptoria preview [T-NNNN] [--open Pn [--no-browser]] [--stop [Pn]] [--now] [--feedback "<text>" | --feedback-file <path>] [--on Pn] [--json]';

/** The longest feedback entry (design 3.4). */
const MAX_FEEDBACK = 4000;

/** What `apptoria preview` talks to besides the factory, injectable for tests. */
export type PreviewCommandDeps = {
  /** Opens a URL in the browser. Default: the command of this platform. */
  opener?: UrlOpener;
  /** How often `--open` reads the row while a preview starts. Default 500 ms. */
  pollMs?: number;
};

type Context = {
  app: Composed;
  io: Io;
  tenantId: string;
  prefix: string;
  liveRunnerId: string | undefined;
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function previewId(value: string, flag: string): string {
  if (!PREVIEW_ID_PATTERN.test(value)) {
    throw new UsageError(`Invalid preview id ${value} for ${flag} (expected P1, P2, ...)`);
  }
  return value;
}

/**
 * `apptoria preview` (milestone 6 design 11.1). Exit 0 done, 1 usage error or unknown id, 2
 * refused. The browser is opened only by `--open`, never by anything else.
 */
export async function previewCommand(
  argv: string[],
  io: Io,
  deps: PreviewCommandDeps = {},
): Promise<number> {
  const { values, positionals } = parse(argv, {
    open: { type: "string" },
    "no-browser": { type: "boolean" },
    stop: { type: "boolean" },
    now: { type: "boolean" },
    feedback: { type: "string" },
    "feedback-file": { type: "string" },
    on: { type: "string" },
    json: { type: "boolean" },
  });
  const feedbackGiven = values.feedback !== undefined || values["feedback-file"] !== undefined;
  const actions = [
    values.open !== undefined,
    Boolean(values.stop),
    Boolean(values.now),
    feedbackGiven,
  ];
  if (actions.filter(Boolean).length > 1) {
    throw new UsageError(`Use one of --open, --stop, --now, or --feedback at a time: ${USAGE}`);
  }
  if (values.feedback !== undefined && values["feedback-file"] !== undefined) {
    throw new UsageError("Use --feedback or --feedback-file, not both");
  }
  if (values.on !== undefined && !feedbackGiven) {
    throw new UsageError("--on goes with --feedback or --feedback-file");
  }
  if (values["no-browser"] && values.open === undefined) {
    throw new UsageError("--no-browser goes with --open");
  }
  const taskId = positionals[0] !== undefined ? requireTaskId(positionals, USAGE) : undefined;
  const extra = positionals.slice(1);
  const stopTarget =
    values.stop && extra[0] !== undefined ? previewId(extra[0], "--stop") : undefined;
  if (extra.length > (values.stop ? 1 : 0)) {
    throw new UsageError(`Unexpected argument ${extra[values.stop ? 1 : 0]}: ${USAGE}`);
  }
  if (!taskId && (actions.some(Boolean) || values.on !== undefined)) {
    throw new UsageError(`Missing the task id: ${USAGE}`);
  }
  let feedbackText: string | undefined;
  if (feedbackGiven) {
    feedbackText =
      typeof values["feedback-file"] === "string"
        ? await readUserFile(values["feedback-file"])
        : String(values.feedback);
    feedbackText = feedbackText.trim();
    if (!feedbackText) throw new UsageError("The feedback is empty");
    if (feedbackText.length > MAX_FEEDBACK) {
      throw new UsageError(
        `The feedback has ${feedbackText.length} characters; at most ${MAX_FEEDBACK} are allowed`,
      );
    }
  }
  const on = typeof values.on === "string" ? previewId(values.on, "--on") : undefined;
  const open = typeof values.open === "string" ? previewId(values.open, "--open") : undefined;

  const { env, app } = await setup(io, false);
  try {
    const live = await app.runners.live(env.tenantId, isRunnerDead);
    const ctx: Context = {
      app,
      io,
      tenantId: env.tenantId,
      prefix: commandPrefix(io.env),
      liveRunnerId: live?.runnerId,
    };
    if (!taskId) return await listAll(ctx, Boolean(values.json));
    const record = await app.store.get(env.tenantId, taskId);
    if (!record) throw new UsageError(`Task ${taskId} not found`);
    const ref = { tenantId: env.tenantId, taskId };
    if (open) {
      return await openPreview(ctx, record, open, {
        browser: !values["no-browser"],
        opener: deps.opener ?? new LocalUrlOpener(),
        pollMs: deps.pollMs ?? 500,
        previewsOff: !previewSettings(app.config).enabled || env.previewsOff,
        waitMs: previewSettings(app.config).openWaitMs,
      });
    }
    if (values.stop) return await stopPreviews(ctx, ref, stopTarget);
    if (values.now) return await requestNow(ctx, record, env.operator);
    if (feedbackText !== undefined) {
      return await addFeedback(ctx, record, {
        text: feedbackText,
        by: env.operator,
        ...(on ? { previewId: on } : {}),
      });
    }
    return await listTask(ctx, record, Boolean(values.json));
  } finally {
    await app.close();
  }
}

/** `apptoria preview`: every preview that is not removed, by task. */
async function listAll(ctx: Context, json: boolean): Promise<number> {
  const { app, io } = ctx;
  const rows = byPreviewNumber(
    (await app.previews.list(ctx.tenantId)).filter((r) => r.status !== "removed"),
  );
  if (json) {
    io.out(JSON.stringify(rows, null, 2));
    return EXIT.ok;
  }
  if (rows.length === 0) {
    io.out("No previews.");
    return EXIT.ok;
  }
  const running = rows.filter((r) => isServed(r, ctx.liveRunnerId)).length;
  io.out(`Previews: ${running} running of ${previewSettings(app.config).maxRunning}`);
  if (ctx.liveRunnerId === undefined) {
    io.out(
      `The background runner is not running, so no preview is served. Start it: ${ctx.prefix} runner start`,
    );
  }
  let current = "";
  for (const row of rows) {
    if (row.taskId !== current) {
      current = row.taskId;
      const record = await app.store.get(ctx.tenantId, row.taskId);
      io.out(`${row.taskId}${record ? `  ${record.task.title}` : ""}`);
    }
    const title = await incrementTitle(app.runLog, row);
    io.out(`  ${previewLine(row, { liveRunnerId: ctx.liveRunnerId, title, prefix: ctx.prefix })}`);
  }
  return EXIT.ok;
}

/** `apptoria preview T-NNNN`: the previews of one task, its note, and its feedback. */
async function listTask(ctx: Context, record: TaskRecord, json: boolean): Promise<number> {
  const { app, io } = ctx;
  const id = record.task.id;
  const ref = { tenantId: ctx.tenantId, taskId: id };
  const rows = byPreviewNumber(
    (await app.previews.list(ctx.tenantId, { taskId: id })).filter((r) => r.status !== "removed"),
  );
  if (json) {
    io.out(JSON.stringify(rows, null, 2));
    return EXIT.ok;
  }
  const mode = previewModeText(record);
  if (rows.length === 0) {
    io.out(`${id} has no previews (mode ${mode}).`);
    return EXIT.ok;
  }
  io.out(`Previews of ${id} (${mode}): ${countsText(rows, ctx.liveRunnerId)}`);
  for (const row of rows) {
    const title = await incrementTitle(app.runLog, row);
    io.out(`  ${previewLine(row, { liveRunnerId: ctx.liveRunnerId, title, prefix: ctx.prefix })}`);
  }
  const newest = rows[rows.length - 1] as PreviewRow;
  io.out(
    `Note of ${newest.previewId}: ${join(app.runLog.runDir(ref), "previews", newest.previewId, "what-to-test.md")}`,
  );
  io.out(feedbackLine(await feedbackState(app.runLog, ref)));
  const served = [...rows].reverse().find((r) => isServed(r, ctx.liveRunnerId));
  if (served) for (const line of previewHints(id, served.previewId, ctx.prefix)) io.out(line);
  if (ctx.liveRunnerId === undefined) {
    io.out(
      `Previews are served by the background runner, which is not running. Start it: ${ctx.prefix} runner start`,
    );
  }
  return EXIT.ok;
}

/** Opens the URL, or prints it with `--no-browser`. A failed browser command is not a refusal. */
async function show(
  ctx: Context,
  row: PreviewRow,
  options: { browser: boolean; opener: UrlOpener },
): Promise<number> {
  const url = row.url ?? "";
  const label = `${row.previewId} of ${row.taskId}`;
  if (!PREVIEW_URL_PATTERN.test(url)) {
    ctx.io.err(
      `${label} has no local URL (${JSON.stringify(url)}). Check: ${ctx.prefix} preview ${row.taskId}`,
    );
    return EXIT.blocked;
  }
  if (!options.browser) {
    ctx.io.out(`${label}: ${url}`);
    return EXIT.ok;
  }
  const opened = await options.opener.open(url);
  if (opened.ok) {
    ctx.io.out(`Opened ${url} (${label})`);
  } else {
    ctx.io.out(`Could not open the browser: ${opened.detail}`);
    ctx.io.out(`${label}: ${url}. Open it by hand.`);
  }
  return EXIT.ok;
}

/**
 * `--open Pn` (design 11.1): opens a served preview, or asks the runner to start it (desired
 * `running`) and waits for the row. The command never starts a server itself.
 */
async function openPreview(
  ctx: Context,
  record: TaskRecord,
  id: string,
  options: {
    browser: boolean;
    opener: UrlOpener;
    pollMs: number;
    previewsOff: boolean;
    waitMs: number;
  },
): Promise<number> {
  const { app, io } = ctx;
  const ref = { tenantId: ctx.tenantId, taskId: record.task.id };
  const label = `${id} of ${record.task.id}`;
  const row = await app.previews.get(ref, id);
  if (!row) throw new UsageError(`${record.task.id} has no preview ${id}`);
  if (options.previewsOff) {
    io.err("Previews are off.");
    return EXIT.blocked;
  }
  if (row.status === "removed" || row.desired === "removed") {
    io.err(`${label} was removed (${row.reason ?? "expired"}).`);
    return EXIT.blocked;
  }
  if (ctx.liveRunnerId === undefined) {
    io.err(
      `Previews are served by the background runner, which is not running. Start it: ${ctx.prefix} runner start`,
    );
    return EXIT.blocked;
  }
  const now = new Date().toISOString();
  if (isServed(row, ctx.liveRunnerId)) {
    await app.previews.update(ref, id, { status: row.status }, { lastOpenedAt: now });
    return show(ctx, row, options);
  }
  // One compare and set, so a supervisor that acts at the same moment is never overwritten.
  let asked = row;
  for (;;) {
    const done = await app.previews.update(
      ref,
      id,
      { status: asked.status },
      { desired: "running", lastOpenedAt: now },
    );
    if (done) break;
    const current = await app.previews.get(ref, id);
    if (!current) throw new UsageError(`${record.task.id} has no preview ${id}`);
    if (current.status === "removed" || current.desired === "removed") {
      io.err(`${label} was removed (${current.reason ?? "expired"}).`);
      return EXIT.blocked;
    }
    if (isServed(current, ctx.liveRunnerId)) return show(ctx, current, options);
    asked = current;
  }
  io.out(`Starting ${label} ...`);
  const deadline = Date.now() + options.waitMs;
  for (;;) {
    await sleep(options.pollMs);
    const current = await app.previews.get(ref, id);
    if (!current) throw new UsageError(`${record.task.id} has no preview ${id}`);
    if (isServed(current, ctx.liveRunnerId)) return show(ctx, current, options);
    if (current.status === "removed" || current.desired === "removed") {
      io.err(`${label} was removed (${current.reason ?? "expired"}).`);
      return EXIT.blocked;
    }
    // A failed start sets desired back to stopped (design 6.4 step 8).
    if (
      current.desired !== "running" &&
      (current.status === "failed" || current.status === "stopped")
    ) {
      const detail = (current.detail ?? "").split(/\r?\n/)[0]?.trim() || "no detail";
      io.err(
        current.status === "failed"
          ? `${label} did not start (${current.reason ?? "internal_error"}): ${detail}`
          : `${label} stopped (${current.reason ?? "operator"}): ${detail}`,
      );
      return EXIT.blocked;
    }
    const runner = await app.runners.live(ctx.tenantId, isRunnerDead);
    if (runner?.runnerId !== ctx.liveRunnerId) {
      io.err(
        `The background runner stopped while ${label} was starting. Start it: ${ctx.prefix} runner start`,
      );
      return EXIT.blocked;
    }
    if (Date.now() >= deadline) {
      io.err(`${label} is still starting. Check: ${ctx.prefix} preview ${record.task.id}`);
      return EXIT.blocked;
    }
  }
}

/** Whether a row runs, starts, or waits to start. */
function stoppable(row: PreviewRow): boolean {
  if (row.status === "removed" || row.desired === "removed") return false;
  return ["running", "starting", "requested"].includes(row.status) || row.desired === "running";
}

/**
 * `--stop [Pn]` (design 11.1): desired `stopped` (reason `operator`) for the live runner to act
 * on. A row nothing serves (no live runner, or a start that never began) is set stopped here.
 */
async function stopPreviews(ctx: Context, ref: TaskRef, only: string | undefined): Promise<number> {
  const { app, io } = ctx;
  const rows = (await app.previews.list(ctx.tenantId, { taskId: ref.taskId })).filter(
    (r) => (only === undefined || r.previewId === only) && stoppable(r),
  );
  if (only !== undefined && !(await app.previews.get(ref, only))) {
    throw new UsageError(`${ref.taskId} has no preview ${only}`);
  }
  if (rows.length === 0) {
    io.out(`No preview of ${ref.taskId} is running.`);
    return EXIT.ok;
  }
  const now = new Date().toISOString();
  let count = 0;
  for (const row of rows) {
    const served = ctx.liveRunnerId !== undefined && row.runnerId === ctx.liveRunnerId;
    const live = served && (row.status === "running" || row.status === "starting");
    if (live) {
      await app.previews.setDesired(ref, row.previewId, "stopped", "operator");
      count += 1;
      continue;
    }
    const done = await app.previews.update(
      ref,
      row.previewId,
      { status: row.status },
      {
        status: row.status === "failed" ? "failed" : "stopped",
        desired: "stopped",
        ...(row.status === "failed" ? {} : { reason: "operator", stoppedAt: now, pid: null }),
      },
    );
    if (done) count += 1;
  }
  const single = rows.length === 1 ? (rows[0] as PreviewRow) : undefined;
  io.out(
    single
      ? `Stopped ${single.previewId} of ${ref.taskId}`
      : `Stopped ${count} previews of ${ref.taskId}`,
  );
  return EXIT.ok;
}

/** The increment the task builds now, from `run.json` and the spec; undefined when unknown. */
async function currentIncrement(app: Composed, ref: TaskRef): Promise<string | undefined> {
  const run = RunStateSchema.safeParse(
    await app.runLog.readJson(ref, "run.json").catch(() => undefined),
  );
  const spec = SpecSchema.safeParse(
    await app.runLog.readJson(ref, "01-spec/spec.json").catch(() => undefined),
  );
  if (!run.success || !spec.success) return undefined;
  return spec.data.increments[run.data.incrementIndex]?.id;
}

/** `--now` (design 11.1 and 5.3): records a preview of the newest verified commit, or a request. */
async function requestNow(ctx: Context, record: TaskRecord, by: string): Promise<number> {
  const { app, io } = ctx;
  const id = record.task.id;
  const result = await app.orchestrator.requestPreview(ctx.tenantId, id, by);
  if (result.status === "recorded" && !["preparing", "requested"].includes(result.preview.status)) {
    // The preview of this unit and commit exists already (design 5.3 step 1).
    const p = result.preview;
    io.out(
      `Preview ${p.previewId} of ${id} already exists for ${result.incrementId} at ${result.sha.slice(0, 7)} (${effectiveStatus(p, ctx.liveRunnerId).text}). Open it: ${ctx.prefix} preview ${id} --open ${p.previewId}`,
    );
    return EXIT.ok;
  }
  if (result.status === "recorded") {
    io.out(
      `Preview ${result.preview.previewId} of ${id} recorded for ${result.incrementId} at ${result.sha.slice(0, 7)}. It starts in the background: ${ctx.prefix} preview ${id}`,
    );
    return EXIT.ok;
  }
  if (result.status === "refused") {
    io.err(
      result.reason === "finished"
        ? `${id} is ${result.state}; its previews were removed.`
        : "Previews are off.",
    );
    return EXIT.blocked;
  }
  const ref = { tenantId: ctx.tenantId, taskId: id };
  const increment = await currentIncrement(app, ref);
  if (result.reason === "no_verified") {
    io.out(
      `${id} has no verified increment yet. The preview is made when ${increment ?? "I1"} is verified.`,
    );
    return EXIT.ok;
  }
  const building = result.state === "building" || result.state === "verifying";
  io.out(
    building && increment
      ? `${id} is building ${increment}. The preview is made when ${increment} is verified.`
      : `${id} is ${result.state}. The preview is made when the next increment or fix is verified.`,
  );
  return EXIT.ok;
}

/** `--feedback` and `--feedback-file` (design 9.1 and 11.1). */
async function addFeedback(
  ctx: Context,
  record: TaskRecord,
  input: { text: string; by: string; previewId?: string },
): Promise<number> {
  const { app, io } = ctx;
  const id = record.task.id;
  const result = await app.orchestrator.addPreviewFeedback(ctx.tenantId, id, input);
  if (result.status === "refused") {
    io.err(
      result.reason === "finished"
        ? `${id} is ${result.state}. Create a new task for this change.`
        : input.previewId
          ? `${id} has no preview ${input.previewId} to comment on.`
          : `${id} has no preview to comment on.`,
    );
    return EXIT.blocked;
  }
  io.out(`Feedback ${result.ref} on ${id} recorded.`);
  if (result.when === "past_last") {
    io.out(
      `${id} is past its last increment. The feedback stops an automatic merge; see ${ctx.prefix} review ${id}`,
    );
  } else if (result.nextIncrementId) {
    io.out(
      `It goes into the analysis when ${result.nextIncrementId} is verified. The build does not stop.`,
    );
  } else {
    io.out("It goes into the analysis when the next increment is verified.");
  }
  return EXIT.ok;
}
