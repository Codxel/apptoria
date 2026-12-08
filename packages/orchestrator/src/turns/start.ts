import {
  type ClaimEntry,
  ClaimFileSchema,
  mergedTaskIds,
  type Project,
  planValidity,
  type RunEvent,
  RunEventSchema,
  type RunState,
  renderReplanFeedback,
  renderTurnNote,
  type Spec,
  type TurnStart,
  TurnStartSchema,
  turnSettings,
  type Workspace,
} from "@apptoria/core";
import { block, type Ctx, event, moveTask } from "../context.js";
import { paths } from "../handlers/paths.js";
import type { Outcome } from "../handlers/types.js";
import { requireRunState, writeRunState } from "../run-state.js";
import { readTurnProductConfig, turnsOffReason } from "./enter.js";

export type BuildStart =
  | { ok: true; ws: Workspace; note?: string }
  | { ok: false; outcome: Outcome };

/** The plan entries of the task: the claim row, else `claim.json`. */
async function planEntries(ctx: Ctx): Promise<ClaimEntry[]> {
  const row = await ctx.d.claims?.get(ctx.ref);
  if (row) return row.entries.filter((e) => e.source === "plan");
  const file = ClaimFileSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, paths.claim));
  return file.success ? file.data.entries : [];
}

/** The tasks it waited behind, from its `turn` events (design 3.3 `behind`). */
async function waitedBehind(ctx: Ctx): Promise<string[]> {
  const text = (await ctx.d.runLog.readText(ctx.ref, "events.jsonl")) ?? "";
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.includes('"turn"')) continue;
    let parsed: RunEvent;
    try {
      parsed = RunEventSchema.parse(JSON.parse(line));
    } catch {
      continue;
    }
    if (parsed.type !== "turn" || parsed.data?.status !== "waiting") continue;
    const behind = parsed.data.behind;
    if (!Array.isArray(behind)) continue;
    for (const id of behind) if (typeof id === "string" && !out.includes(id)) out.push(id);
  }
  return out;
}

async function readTurn(ctx: Ctx): Promise<TurnStart | undefined> {
  const parsed = TurnStartSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, paths.turn));
  return parsed.success ? parsed.data : undefined;
}

/** The note of the current plan version, when one was written. */
async function noteOf(ctx: Ctx, turn: TurnStart | undefined, planVersion: number) {
  if (!turn || turn.planVersion !== planVersion || !turn.note.written) return undefined;
  return (await ctx.d.runLog.readText(ctx.ref, paths.turnNote)) ?? undefined;
}

/**
 * Build start (milestone 7 design 5.6), for an increment unit, after `ensureWorkspace` and before
 * the verification commands are discovered. When the task branch has no commit of its own, it is
 * moved to the current default branch tip (`workspace.baseSha` follows), the plan's files are
 * compared between the plan's base and that tip, the plan is checked (V1 to V3), and the note for
 * the builder is written. Re-entrant: returns at once when `turn.json` holds the current plan
 * version and the tip, or when the branch has commits. Returns the workspace to build in and the
 * note, or the handler's outcome when the plan no longer fits.
 */
export async function prepareBuildStart(
  ctx: Ctx,
  input: { project: Project; ws: Workspace; state: RunState; spec: Spec },
): Promise<BuildStart> {
  const { project, state } = input;
  let ws = input.ws;
  const { host, runLog } = ctx.d;
  const turn = await readTurn(ctx);
  const head = (await host.head(ws)).sha;
  const tip = await host.branchSha(project, ws.baseRef);
  const note = await noteOf(ctx, turn, state.planVersion);
  const done = (w: Workspace): BuildStart => ({ ok: true, ws: w, ...(note ? { note } : {}) });
  if (tip === undefined) return done(ws);
  const same = turn?.planVersion === state.planVersion;
  if (same && turn?.startBaseSha === tip && ws.baseSha === tip) return done(ws);

  // Step 1: a branch with commits of its own is never moved. A head at the tip that differs from
  // the recorded base is a refresh a crash did not record (step 3).
  const repair = head !== ws.baseSha && head === tip;
  if (head !== ws.baseSha && !repair) return done(ws);

  const product = await readTurnProductConfig(ctx, project);
  if (turnsOffReason(ctx, product.config) !== undefined) return done(ws);

  // The plan's base: the first start of this plan version recorded it, else the workspace base.
  const planBaseSha = same && turn ? turn.planBaseSha : ws.baseSha;
  const claim = await ctx.d.claims?.get(ctx.ref);
  const behind =
    claim?.turnAt !== claim?.queuedAt || claim?.skippedBy ? await waitedBehind(ctx) : [];
  const record = (fields: Partial<TurnStart>): TurnStart =>
    TurnStartSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      planVersion: state.planVersion,
      waited: behind.length > 0 || claim?.skippedBy !== undefined,
      behind,
      ...(claim?.skippedBy !== undefined ? { skippedBy: claim.skippedBy } : {}),
      planBaseSha,
      startBaseSha: tip,
      refreshed: false,
      mergedTasks: [],
      changed: [],
      invalid: [],
      note: { written: false, chars: 0, truncated: false },
      startedAt: ctx.d.now().toISOString(),
      ...fields,
    });

  // Step 2: the default branch did not move since the plan.
  if (tip === planBaseSha && head === tip && ws.baseSha === tip) {
    await runLog.writeJson(ctx.ref, paths.turn, record({}), "internal");
    return { ok: true, ws };
  }

  // Step 3: the refresh. The branch has no commit of its own, so this is a fast-forward.
  if (!repair) {
    const merged = await host.mergeDefaultInto(ws, { targetSha: tip });
    if (merged.status !== "fast_forwarded" && merged.status !== "up_to_date") {
      throw new Error(
        `${ctx.task.id}: refreshing the task branch to ${tip} gave ${merged.status}, not a fast-forward`,
      );
    }
  }
  ws = { ...ws, baseSha: tip };
  const fresh = await requireRunState(runLog, ctx.ref);
  await writeRunState(runLog, ctx.ref, { ...fresh, workspace: ws });

  // Step 4: what changed in the plan's files, and who changed it.
  const entries = await planEntries(ctx);
  const compared =
    entries.length > 0
      ? await host.compare(project, {
          from: planBaseSha,
          to: tip,
          paths: entries.map((e) => e.path),
          patch: true,
        })
      : { files: [] };
  const commits = await host.commitsSince(ws, planBaseSha);
  const subjects = commits.map((c) => c.subject);
  const mergedIds = mergedTaskIds(subjects);
  const mergedTasks = mergedIds.map((taskId) => {
    const subject = subjects
      .find((s) => s.startsWith(`Merge ${taskId}:`))
      ?.slice(`Merge ${taskId}:`.length)
      .trim();
    return { taskId, ...(subject ? { subject } : {}) };
  });
  const changed = compared.files.map((f) => ({
    path: f.path,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
  }));

  // Step 5: validity.
  const trackedAfter = await host.listFiles(ws);
  const invalid = planValidity({
    entries,
    changes: compared.files,
    trackedAfter,
    ...(mergedIds.length > 0 ? { by: mergedIds.join(", ") } : {}),
  });
  const base = { refreshed: true, mergedTasks: mergedIds, changed };

  // Step 6: the plan no longer fits.
  if (invalid.length > 0) {
    await runLog.writeJson(ctx.ref, paths.turn, record({ ...base, invalid }), "internal");
    const settings = turnSettings(ctx.d.config);
    const first = invalid[0] as string;
    const now = await requireRunState(runLog, ctx.ref);
    const replans = now.replanCount ?? 0;
    if (replans < settings.maxReplans) {
      // The spec of this version is kept, so the new plan's approval compares with it.
      const current = await runLog.readJson(ctx.ref, paths.spec);
      if (current !== undefined) {
        await runLog.writeJson(ctx.ref, paths.specVersion(state.planVersion), current, "internal");
      }
      await writeRunState(runLog, ctx.ref, {
        ...now,
        pendingFeedback: renderReplanFeedback(invalid),
        replanCount: replans + 1,
      });
      await moveTask(
        ctx,
        "building",
        "analyzing",
        `The plan no longer fits the default branch: ${first}. Planning again`,
      );
      await ctx.d.notifier.notify({
        taskId: ctx.task.id,
        level: "info",
        message: `The plan no longer fits the default branch (${first}). Planning again; you are asked only if the scope changes.`,
      });
      return { ok: false, outcome: "continue" };
    }
    await block(
      ctx,
      "building",
      `The plan no longer fits the default branch: ${invalid.join("; ")}. Resume with instructions or cancel`,
    );
    return { ok: false, outcome: "park" };
  }

  // Step 7: valid, with changes in the plan's files: the note.
  if (changed.length > 0) {
    const rendered = renderTurnNote({
      changes: compared.files,
      patch: compared.patch ?? "",
      mergedTasks,
      noteMaxChars: turnSettings(ctx.d.config).noteMaxChars,
      noteMaxFileChars: turnSettings(ctx.d.config).noteMaxFileChars,
    });
    await runLog.writeText(ctx.ref, paths.turnNote, rendered.text, "internal");
    await runLog.writeJson(
      ctx.ref,
      paths.turn,
      record({
        ...base,
        note: { written: true, chars: rendered.chars, truncated: rendered.truncated },
      }),
      "internal",
    );
    await event(ctx, {
      type: "notice",
      step: "build",
      note: `Build starts from the default branch at ${tip.slice(0, 7)}; ${changed.length} expected file${changed.length === 1 ? "" : "s"} changed since the plan (note: ${paths.turnNote})`,
      data: { turnNote: paths.turnNote, changed: changed.length },
    });
    return { ok: true, ws, note: rendered.text };
  }

  // Step 8: valid, nothing of the plan's files changed.
  await runLog.writeJson(ctx.ref, paths.turn, record(base), "internal");
  return { ok: true, ws };
}
