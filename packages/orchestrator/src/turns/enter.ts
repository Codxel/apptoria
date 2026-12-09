import {
  type ClaimBlocker,
  type ClaimEntry,
  ClaimFileSchema,
  entriesOverlap,
  normalizePlanPath,
  type Project,
  type ProjectVerifyConfig,
  ProjectVerifyConfigSchema,
  pathKey,
  planClaimEntries,
  type RunState,
  resolveSharedFiles,
  type TaskState,
  turnSettings,
} from "@apptoria/core";
import { type Ctx, ensureWorkspace, event, loadProject, moveTask } from "../context.js";
import { readSpec } from "../handlers/load.js";
import { paths } from "../handlers/paths.js";
import { requireRunState, writeRunState } from "../run-state.js";

/** The command the notices name (as in the other notices of the orchestrator). */
export const TURN_PREFIX = "apptoria";

/**
 * `brain/factory.json` of the product at the default branch tip for the turn check and the sync
 * (milestone 7 design 5.4 step 2). A file that cannot be read gives the profile defaults and a
 * problem for one notice event; a missing file is no problem.
 */
export async function readTurnProductConfig(
  ctx: Ctx,
  project: Project,
): Promise<{ config: ProjectVerifyConfig; problem?: string }> {
  let text: string | undefined;
  try {
    const { headSha } = await ctx.d.host.inspect(project);
    text = await ctx.d.host.readFileAt(project, headSha, "brain/factory.json");
  } catch (error) {
    return { config: {}, problem: (error as Error).message };
  }
  if (text === undefined) return { config: {} };
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    return { config: {}, problem: `not valid JSON (${(error as Error).message})` };
  }
  const parsed = ProjectVerifyConfigSchema.safeParse(json);
  if (!parsed.success) {
    return { config: {}, problem: parsed.error.issues[0]?.message ?? "invalid" };
  }
  return { config: parsed.data };
}

/** Why turns are off for this task, or undefined when they are on (design 5.4 step 1). */
export function turnsOffReason(ctx: Ctx, product: ProjectVerifyConfig): string | undefined {
  if (!ctx.d.claims) return "no claim store";
  if (!turnSettings(ctx.d.config).enabled) return "turns are off in the factory config";
  if (ctx.d.env.turnsOff) return "turns are off (APPTORIA_TURNS)";
  if (product.files?.turns === false) return "turns are off for this product";
  return undefined;
}

/** `src/cart.ts (+1 more)`: the first common path and how many more. */
export function pathsText(list: readonly string[]): string {
  const first = list[0] ?? "";
  return list.length > 1 ? `${first} (+${list.length - 1} more)` : first;
}

/**
 * Whether the task's branch already holds work of its own (design 5.4 step 7, 5.8): built
 * increments kept by preview feedback, or commits past the recorded base.
 */
async function buildStarted(ctx: Ctx, state: RunState): Promise<boolean> {
  if (state.feedbackResume) return true;
  const ws = state.workspace;
  if (!ws || !ctx.d.pathExists(ws.path)) return false;
  try {
    return (await ctx.d.host.head(ws)).sha !== ws.baseSha;
  } catch {
    return false;
  }
}

export type EnterMode =
  /** Move `from -> building`, or `from -> awaiting_turn` when a claim ahead overlaps. */
  | { kind: "build"; from: Extract<TaskState, "plan_ready" | "plan_review">; note: string }
  /** Every increment is built (feedback resume): only update the claim; the caller moves. */
  | { kind: "claim_only" };

/**
 * The turn check (milestone 7 design 5.4), under the task lock, re-entrant. `cursor` makes the
 * run state of the build from the current one; it is written before the move, so a crash between
 * the two repeats the same move. Returns the state the task moved to, or undefined for
 * `claim_only`.
 */
export async function enterBuild(
  ctx: Ctx,
  mode: EnterMode,
  cursor: (state: RunState) => RunState,
): Promise<TaskState | undefined> {
  const project = await loadProject(ctx);
  const product = await readTurnProductConfig(ctx, project);
  const off = turnsOffReason(ctx, product.config);
  const claims = ctx.d.claims;
  if (off !== undefined || !claims) {
    if (mode.kind === "claim_only") return undefined;
    const state = await requireRunState(ctx.d.runLog, ctx.ref);
    await writeRunState(ctx.d.runLog, ctx.ref, cursor(state));
    await moveTask(ctx, mode.from, "building", mode.note);
    return "building";
  }

  // Step 2: the spec, the product's shared files, and the tracked files of the worktree.
  if (product.problem !== undefined) {
    await event(ctx, {
      type: "notice",
      note: `brain/factory.json could not be read (${product.problem}); the turn check uses the default shared files`,
    });
  }
  const { ws } = await ensureWorkspace(ctx);
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const spec = await readSpec(ctx);
  const shared = resolveSharedFiles(product.config).map((s) => s.path);
  const tracked = await ctx.d.host.listFiles(ws);
  const settings = turnSettings(ctx.d.config);

  // Step 3: the entries and claim.json.
  const { entries, dropped } = planClaimEntries({
    affectedFiles: spec.affectedFiles,
    shared,
    trackedFiles: tracked,
    maxEntries: settings.maxEntries,
  });
  await ctx.d.runLog.writeJson(
    ctx.ref,
    paths.claim,
    ClaimFileSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      planVersion: state.planVersion,
      entries,
      dropped,
      sharedFiles: shared,
      createdAt: ctx.d.now().toISOString(),
    }),
    "internal",
  );
  const notable = dropped.filter((d) => d.reason !== "shared_file");
  if (notable.length > 0) {
    await event(ctx, {
      type: "notice",
      note: `Expected files that hold no turn: ${notable
        .slice(0, 5)
        .map((d) => `${d.path} (${d.reason})`)
        .join(", ")}${notable.length > 5 ? ` (+${notable.length - 5} more)` : ""}`,
      data: { dropped: notable.length },
    });
  }

  // Step 4: the row, in one transaction.
  const started = await buildStarted(ctx, state);
  const before = await claims.get(ctx.ref);
  const result = await claims.enter({
    ref: ctx.ref,
    projectId: ctx.task.projectId,
    planVersion: state.planVersion,
    entries,
  });

  // Step 7: a task whose build already started never waits again (design 5.8).
  if (started || mode.kind === "claim_only") {
    const known = new Set((before?.entries ?? []).map((e) => e.key));
    const fresh = entries.filter((e) => !known.has(e.key));
    const overlaps =
      fresh.length > 0 ? await claims.addEntries(ctx.ref, fresh, state.planVersion) : [];
    if (overlaps.length > 0) await announceOverlap(ctx, overlaps);
    if (mode.kind === "claim_only") return undefined;
    await writeRunState(ctx.d.runLog, ctx.ref, cursor(state));
    await moveTask(ctx, mode.from, "building", mode.note);
    return "building";
  }

  if (result.claim.status === "holding") {
    // Step 5.
    const open = await claims.list(ctx.task.tenantId, { projectId: ctx.task.projectId });
    await event(ctx, {
      type: "turn",
      note: "holds its files",
      data: { status: "holding", openClaims: open.length - 1, entries: entries.length },
    });
    await writeRunState(ctx.d.runLog, ctx.ref, cursor(state));
    await moveTask(ctx, mode.from, "building", mode.note);
    return "building";
  }

  // Step 6: waiting. The build cursor is written now, so the later move needs no write.
  await waitForTurn(ctx, mode.from, result.blockers, entries);
  await writeRunState(ctx.d.runLog, ctx.ref, cursor(state));
  const first = result.blockers[0] as ClaimBlocker;
  await moveTask(
    ctx,
    mode.from,
    "awaiting_turn",
    `Waits for its turn behind ${first.taskId}: ${pathsText(first.paths)}`,
  );
  const ahead = await ctx.d.store.get(ctx.task.tenantId, first.taskId);
  const id = ctx.task.id;
  await ctx.d.notifier.notify({
    taskId: id,
    level: "info",
    message: `Waits for its turn behind ${first.taskId}${ahead ? ` (${ahead.state})` : ""}: ${pathsText(first.paths)}. It uses no slot and spends nothing. Line: ${TURN_PREFIX} turn ${id}. Skip: ${TURN_PREFIX} turn ${id} --skip`,
  });
  return "awaiting_turn";
}

async function waitForTurn(
  ctx: Ctx,
  from: TaskState,
  blockers: readonly ClaimBlocker[],
  entries: readonly ClaimEntry[],
): Promise<void> {
  await event(ctx, {
    type: "turn",
    note: `waits behind ${blockers.map((b) => b.taskId).join(", ")}`,
    data: {
      status: "waiting",
      from,
      behind: blockers.map((b) => b.taskId),
      paths: [...new Set(blockers.flatMap((b) => b.paths))],
      entries: entries.length,
    },
  });
}

/** Design 5.4 step 7: new entries of a building task overlap another open claim. */
export async function announceOverlap(ctx: Ctx, overlaps: readonly ClaimBlocker[]): Promise<void> {
  const first = overlaps[0] as ClaimBlocker;
  const all = [...new Set(overlaps.flatMap((o) => o.paths))];
  await event(ctx, {
    type: "turn",
    note: `new expected files overlap ${overlaps.map((o) => o.taskId).join(", ")}`,
    data: { status: "overlap", with: overlaps.map((o) => o.taskId), paths: all },
  });
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "warn",
    message: `New expected files overlap ${first.taskId}: ${pathsText(first.paths)}. Both go on; the second to merge is synced.`,
  });
}

/**
 * Claim growth (milestone 7 design 5.8): after a verified unit, the files the task really changed
 * that its plan did not list are added to its row as `built` entries, shared files left out. It
 * never makes the task wait; later tasks see what it touches. A failure is one notice event.
 */
export async function growClaim(ctx: Ctx, state: RunState): Promise<void> {
  const claims = ctx.d.claims;
  const ws = state.workspace;
  if (!claims || !ws) return;
  try {
    const row = await claims.get(ctx.ref);
    if (!row || row.status === "released") return;
    const project = await loadProject(ctx);
    const product = await readTurnProductConfig(ctx, project);
    if (turnsOffReason(ctx, product.config) !== undefined) return;
    const shared = new Set(resolveSharedFiles(product.config).map((s) => pathKey(s.path)));
    const known = row.entries;
    const built: ClaimEntry[] = [];
    for (const file of await ctx.d.host.changedFiles(ws, ws.baseSha)) {
      const n = normalizePlanPath(file);
      if (!n.ok || shared.has(n.key)) continue;
      const entry: ClaimEntry = { path: n.path, key: n.key, kind: "file", source: "built" };
      if (known.some((k) => entriesOverlap(k, entry)) || built.some((b) => b.key === n.key)) {
        continue;
      }
      built.push(entry);
    }
    if (built.length > 0) await claims.addEntries(ctx.ref, built);
  } catch (error) {
    await event(ctx, {
      type: "notice",
      note: `Built files not added to the claim: ${(error as Error).message}`,
    }).catch(() => undefined);
  }
}
