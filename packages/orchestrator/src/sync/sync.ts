import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  BuildReportSchema,
  classifySync,
  isBrainOnly,
  lockfileCommands,
  type PackageManagerName,
  type Project,
  type ProjectVerifyConfig,
  packageInstallCommand,
  type RunState,
  resolveSharedFiles,
  type SharedFileRule,
  type SyncIntegrateReason,
  type SyncKind,
  type SyncRecord,
  sharedRuleOf,
  syncSettings,
  type Verdict,
  VerdictSchema,
  type Workspace,
} from "@apptoria/core";
import { type Ctx, event, moveTask } from "../context.js";
import { paths } from "../handlers/paths.js";
import { readinessOf, worktreeAt } from "../handlers/risk.js";
import { recordFailure } from "../learning/failures.js";
import { commitAuthorFor } from "../product-traces.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { readTurnProductConfig } from "../turns/enter.js";
import { syncRoundOf, writeSyncRecord } from "./carry.js";
import { type CombinedFile, combineSharedFiles } from "./combine.js";

/** The command the notices name (as in the other notices of the orchestrator). */
const PREFIX = "apptoria";

export type SyncTrigger = SyncRecord["trigger"];

/** What `syncBeforeGate` did (milestone 7 design 6.1). */
export type SyncAnswer =
  /** Nothing to sync: go on to the classification. */
  | { status: "none" }
  /** The default branch moved only in `brain/`: go on, and the gate counts it as up to date. */
  | { status: "brain_only"; commits: number }
  /** Not synced (switched off, or the limit): go on; `base_moved` blocks as before. */
  | { status: "off"; reason: string; limit?: number }
  /** The task was moved; the handler returns `continue`. */
  | { status: "started" };

/** The fixed instruction of the round a sync opens, by kind (design 6.4). */
export const SYNC_INSTRUCTIONS: Readonly<Record<SyncKind, string>> = {
  clean:
    "The default branch moved after the review. The factory merged it into this branch; no file of the change was touched. Keep both changes working.",
  shared:
    "The default branch moved after the review. The factory merged it into this branch and combined the shared files by rule. Keep both changes working.",
  integrate:
    "The default branch moved after the review and changed files this change also touches. The factory merged it into this branch. Keep both changes working, resolve every conflict, run the tests, and commit.",
};

const MANIFEST = "package.json";
const LOCKFILES: Readonly<Record<PackageManagerName, string>> = {
  pnpm: "pnpm-lock.yaml",
  yarn: "yarn.lock",
  bun: "bun.lock",
  npm: "package-lock.json",
};
const LOCKFILE_NAMES = new Set([...Object.values(LOCKFILES), "bun.lockb"]);

/** Why the sync is off for this task, or undefined when it is on (design 3.6). */
export function syncOffReason(ctx: Ctx, product: ProjectVerifyConfig): string | undefined {
  if (!syncSettings(ctx.d.config).enabled) return "sync is off in the factory config";
  if (ctx.d.env.syncOff) return "sync is off (APPTORIA_SYNC)";
  if (product.files?.sync === false) return "sync is off for this product";
  return undefined;
}

/** Both names of every changed file between two commits. */
async function changedPaths(ctx: Ctx, project: Project, from: string, to: string) {
  const { files } = await ctx.d.host.compare(project, { from, to });
  return [...new Set(files.flatMap((f) => (f.oldPath ? [f.oldPath, f.path] : [f.path])))];
}

/**
 * The move of the default branch since the reviewed head forked from it: `B`, the files of the
 * change (`B..R`), and the files of the default branch (`B..M`) (design 6.2).
 */
export async function defaultMove(
  ctx: Ctx,
  input: { project: Project; ws: Workspace; headSha: string; defaultSha: string },
): Promise<{ base: string; mine: string[]; theirs: string[] }> {
  const { project } = input;
  const base =
    (await ctx.d.host.mergeBase(project, { a: input.headSha, b: input.defaultSha })) ??
    input.ws.baseSha;
  const [mine, theirs] = await Promise.all([
    changedPaths(ctx, project, base, input.headSha),
    changedPaths(ctx, project, base, input.defaultSha),
  ]);
  return { base, mine, theirs };
}

/**
 * Whether the default branch moved only in `brain/` (not `brain/factory.json`) since `headSha`
 * forked from it (design 6.2 case a'), with the number of first-parent commits. Such a move
 * counts as up to date.
 */
export async function brainOnlyMove(
  ctx: Ctx,
  input: { project: Project; ws: Workspace; headSha: string; defaultSha: string },
): Promise<{ brainOnly: boolean; commits: number }> {
  try {
    const move = await defaultMove(ctx, input);
    if (!isBrainOnly(move.theirs)) return { brainOnly: false, commits: 0 };
    const moves = await ctx.d.host.defaultBranchMoves(input.project, {
      from: move.base,
      to: input.defaultSha,
    });
    return { brainOnly: true, commits: moves.commits.length };
  } catch {
    return { brainOnly: false, commits: 0 };
  }
}

/** What started the sync: the Operator's approval, a move found at `automerge`, or the gate. */
async function triggerOf(ctx: Ctx, state: RunState): Promise<SyncTrigger> {
  if (state.pendingApproval) return "approve";
  const events = await ctx.d.store.events(ctx.task.tenantId, ctx.task.id);
  const last = events.at(-1);
  return last?.to === "risk" && last.from === "automerge" ? "automerge" : "risk";
}

/**
 * The merge-time sync (milestone 7 design 6.1 to 6.6), at the start of `risk`, under the task
 * lock. Re-entrant: a `sync.json` of round `N + 1` for the same reviewed head is continued from
 * its status. Never touches the default branch.
 */
export async function syncBeforeGate(
  ctx: Ctx,
  input: { state: RunState; verdict: Verdict; project: Project; ws: Workspace },
): Promise<SyncAnswer> {
  const { state, verdict, project, ws } = input;
  const reviewed = state.reviewRound ?? 1;
  const next = reviewed + 1;
  const existing = await syncRoundOf(ctx, next);
  if (
    existing &&
    existing.reviewedHeadSha === verdict.headSha &&
    (existing.status === "started" || existing.status === "merged")
  ) {
    const product = await readTurnProductConfig(ctx, project);
    return continueSync(ctx, { record: existing, project, ws, product: product.config });
  }

  if (!(await worktreeAt(ctx, ws, verdict.headSha))) return { status: "none" };
  const product = await readTurnProductConfig(ctx, project);
  const off = syncOffReason(ctx, product.config);
  if (off !== undefined) return { status: "off", reason: off };
  const readiness = await readinessOf(ctx, project, verdict.headSha);
  if (readiness.upToDate || readiness.alreadyMerged) return { status: "none" };

  const defaultSha = readiness.defaultSha;
  const move = await defaultMove(ctx, {
    project,
    ws,
    headSha: verdict.headSha,
    defaultSha,
  });
  if (isBrainOnly(move.theirs)) {
    const moves = await ctx.d.host.defaultBranchMoves(project, { from: move.base, to: defaultSha });
    const count = moves.commits.length;
    await event(ctx, {
      type: "notice",
      step: "risk",
      note: `The default branch moved only in brain/ (${count} commit${count === 1 ? "" : "s"}); no sync`,
      data: { defaultSha },
    });
    return { status: "brain_only", commits: count };
  }

  const settings = syncSettings(ctx.d.config);
  const done = state.syncCount ?? 0;
  const trigger = await triggerOf(ctx, state);
  // The Operator's approval syncs once past the limit (design 6.9).
  const limit = settings.maxPerTask + (trigger === "approve" ? 1 : 0);
  if (done >= limit) {
    return { status: "off", reason: `synced ${done} times already`, limit: done };
  }

  if (product.problem !== undefined) {
    await event(ctx, {
      type: "notice",
      step: "risk",
      note: `brain/factory.json could not be read (${product.problem}); the sync uses the default shared files`,
    });
  }
  const shared = resolveSharedFiles(product.config);
  const found = classifySync({ mine: move.mine, theirs: move.theirs, shared });
  // Commits with no file change (case a) still need the merge to be up to date: a clean sync.
  const classified =
    found.kind === "up_to_date" || found.kind === "brain_only"
      ? { kind: "clean" as const, common: [] as string[] }
      : found;
  const record = await writeSyncRecord(ctx, {
    schemaVersion: 1,
    taskId: ctx.task.id,
    round: next,
    n: done + 1,
    trigger,
    kind: classified.kind,
    status: "started",
    reviewedHeadSha: verdict.headSha,
    reviewedRound: reviewed,
    oldBaseSha: move.base,
    defaultBranch: readiness.defaultBranch,
    defaultSha,
    mine: move.mine,
    theirs: move.theirs,
    common: classified.common,
    shared: [],
    conflicts: [],
    builder: false,
    startedAt: ctx.d.now().toISOString(),
  });
  const sharedCount = classified.kind === "clean" ? 0 : classified.shared.length;
  await event(ctx, {
    type: "notice",
    step: "risk",
    note: `Sync ${record.n} started (${record.kind}): default branch at ${defaultSha.slice(0, 12)}${sharedCount > 0 ? `, ${sharedCount} shared file${sharedCount === 1 ? "" : "s"}` : ""}`,
    data: { sync: { n: record.n, round: record.round, kind: record.kind, status: "started" } },
  });
  return continueSync(ctx, { record, project, ws, product: product.config });
}

/** The shared files among the common files, with their rules. */
function commonShared(record: SyncRecord, shared: readonly SharedFileRule[]): SharedFileRule[] {
  const out: SharedFileRule[] = [];
  for (const path of record.common) {
    const rule = sharedRuleOf(shared, path);
    if (rule) out.push({ path, rule: rule.rule });
  }
  return out;
}

/** The sync merge message: no task id, since it stays in the product history (milestone 8 item 24). */
function mergeMessage(_ctx: Ctx, record: SyncRecord): string {
  return `Merge ${record.defaultBranch} at ${record.defaultSha.slice(0, 12)}`;
}

/** Steps 2 to 6 of design 6.3, from the status of the record. */
async function continueSync(
  ctx: Ctx,
  input: { record: SyncRecord; project: Project; ws: Workspace; product: ProjectVerifyConfig },
): Promise<SyncAnswer> {
  const { project, ws, product } = input;
  let record = input.record;
  const { host } = ctx.d;

  if (record.status === "started") {
    const merged = await host.mergeDefaultInto(ws, {
      targetSha: record.defaultSha,
      message: mergeMessage(ctx, record),
      commit: false,
      author: (await commitAuthorFor(ctx, project)).author,
    });
    if (merged.status === "ready" || merged.status === "conflicts") {
      const rules = commonShared(record, resolveSharedFiles(product));
      const combined = await combineSharedFiles(ctx, {
        project,
        round: record.round,
        base: record.oldBaseSha,
        ours: record.reviewedHeadSha,
        theirs: record.defaultSha,
        rules,
      });
      const writes = combined.filter(
        (c): c is CombinedFile & { text: string } => c.text !== undefined,
      );
      await host.resolveMergePaths(
        ws,
        writes.map((c) => ({ path: c.path, text: c.text })),
      );
      const state = await host.mergeState(ws);
      const written = new Set(writes.map((c) => c.path));
      const conflicts = merged.status === "conflicts" ? merged.files : [];
      const refused = combined.find((c) => c.result === "refused");
      const refusedPaths = new Set(
        combined.filter((c) => c.result === "refused").map((c) => c.path),
      );
      // Unmerged paths that no rule covers: a conflict; a refused shared file is a refusal.
      const left = state.unmerged.filter((p) => !written.has(p) && !refusedPaths.has(p));
      record = await writeSyncRecord(ctx, {
        ...record,
        shared: combined.map(({ text: _text, ...rest }) => rest),
        conflicts,
      });
      if (left.length > 0) {
        return integrate(ctx, { record, ws, product, reason: "merge_conflict", inProgress: true });
      }
      if (refused) {
        return integrate(ctx, { record, ws, product, reason: "combine_refused", inProgress: true });
      }
      const concluded = await host.concludeMerge(ws, {
        message: mergeMessage(ctx, record),
        author: (await commitAuthorFor(ctx, project)).author,
      });
      record = await writeSyncRecord(ctx, {
        ...record,
        status: "merged",
        syncedHeadSha: concluded.headSha,
      });
    } else {
      // A rerun after the merge commit (up_to_date), or a merge git committed on its own.
      record = await writeSyncRecord(ctx, {
        ...record,
        status: "merged",
        syncedHeadSha: merged.headSha,
      });
    }
  }

  // Step 5: the install, once per sync.
  if (record.install === undefined) {
    const installed = await installAfterSync(ctx, { record, project, ws, product });
    record = installed.record;
    if (installed.failed) {
      return integrate(ctx, { record, ws, product, reason: installed.failed, inProgress: false });
    }
  }

  if (record.kind === "integrate") {
    return integrate(ctx, { record, ws, product, reason: "common_files", inProgress: false });
  }

  // Step 6: the sync round, verified with no builder.
  await openSyncRound(ctx, { record, ws, codeBuilt: true });
  const combined = record.shared.filter((s) => s.result !== "refused");
  const what = combined
    .map((s) =>
      s.rule === "lockfile"
        ? "lockfile regenerated"
        : `${s.path} combined${s.detail ? ` (${s.detail})` : ""}`,
    )
    .join("; ");
  await event(ctx, {
    type: "notice",
    step: "risk",
    note: `Sync ${record.n}: merged ${record.defaultBranch} at ${record.defaultSha.slice(0, 12)}${what ? `; ${what}` : ""}`,
    data: { sync: { n: record.n, round: record.round, kind: record.kind, status: record.status } },
  });
  await moveTask(
    ctx,
    "risk",
    "verifying",
    `Sync ${record.n}: merged ${record.defaultBranch} at ${record.defaultSha.slice(0, 7)}; verifying again`,
  );
  return { status: "started" };
}

/**
 * Starts the merge of a sync again when it should be in progress and was lost (design 6.6): a
 * builder attempt ran `git reset` or `git stash`, or the worker crashed in between. Nothing when
 * a merge is in progress or the default branch tip is already part of the head. The combined
 * shared files are written and staged again. Idempotent.
 */
export async function ensureSyncMerge(
  ctx: Ctx,
  input: { record: SyncRecord; project: Project; ws: Workspace },
): Promise<void> {
  const { record, project, ws } = input;
  if (record.status !== "conflicted") return;
  const { host } = ctx.d;
  if ((await host.mergeState(ws)).inProgress) return;
  const head = (await host.head(ws)).sha;
  if ((await host.mergeBase(project, { a: record.defaultSha, b: head })) === record.defaultSha) {
    return;
  }
  const merged = await host.mergeDefaultInto(ws, {
    targetSha: record.defaultSha,
    message: mergeMessage(ctx, record),
    commit: false,
    author: (await commitAuthorFor(ctx, project)).author,
  });
  if (merged.status === "ready" || merged.status === "conflicts") {
    const product = await readTurnProductConfig(ctx, project);
    const combined = await combineSharedFiles(ctx, {
      project,
      round: record.round,
      base: record.oldBaseSha,
      ours: record.reviewedHeadSha,
      theirs: record.defaultSha,
      rules: commonShared(record, resolveSharedFiles(product.config)),
    });
    await host.resolveMergePaths(
      ws,
      combined.flatMap((c) => (c.text !== undefined ? [{ path: c.path, text: c.text }] : [])),
    );
  }
  await event(ctx, {
    type: "notice",
    step: "build",
    note: `Sync ${record.n}: the merge in progress was lost; started it again (${merged.status})`,
  });
}

/** The package manager of a commit, from its manifest and lockfile (as verification detects it). */
async function packageManagerAt(
  ctx: Ctx,
  project: Project,
  sha: string,
): Promise<{ pm: PackageManagerName; hasLockfile: boolean } | undefined> {
  const at = async (path: string) =>
    (await ctx.d.host.readFileAt(project, sha, path)) !== undefined;
  if (!(await at(MANIFEST))) return undefined;
  if (await at("pnpm-lock.yaml")) return { pm: "pnpm", hasLockfile: true };
  if (await at("yarn.lock")) return { pm: "yarn", hasLockfile: true };
  if ((await at("bun.lockb")) || (await at("bun.lock"))) return { pm: "bun", hasLockfile: true };
  return { pm: "npm", hasLockfile: await at("package-lock.json") };
}

/**
 * Step 5 of design 6.3: the regeneration after a combined `package.json` or a common lockfile
 * (7.3), committed by code as a second commit, or the install verification would run when only
 * the default branch changed the manifest or the lockfile. Returns the integrate reason when the
 * command failed or touched another tracked file.
 */
async function installAfterSync(
  ctx: Ctx,
  input: { record: SyncRecord; project: Project; ws: Workspace; product: ProjectVerifyConfig },
): Promise<{ record: SyncRecord; failed?: SyncIntegrateReason }> {
  const { project, ws, product } = input;
  let record = input.record;
  const head = record.syncedHeadSha ?? (await ctx.d.host.head(ws)).sha;
  const pm = await packageManagerAt(ctx, project, head);
  if (!pm) return { record };
  const regenerate = record.shared.some(
    (s) => s.result !== "refused" && (s.rule === "package_json" || s.rule === "lockfile"),
  );
  const theirsTouch = record.theirs.some((p) => p === MANIFEST || LOCKFILE_NAMES.has(p));
  if (!regenerate && !theirsTouch) return { record };
  const command = regenerate
    ? (product.files?.regenerate ?? lockfileCommands(pm.pm))
    : packageInstallCommand(pm.pm, pm.hasLockfile);
  const result = await ctx.d.commands.run({
    cwd: ws.path,
    command,
    timeoutMs: syncSettings(ctx.d.config).installTimeoutMs,
    env: { CI: "1" },
  });
  await ctx.d.runLog.writeText(
    ctx.ref,
    paths.syncInstallLog(record.round),
    `$ ${command}\n${result.output}${result.timedOut ? "\n(timed out)" : ""}\nexit ${result.exitCode}\n`,
    "internal",
  );
  record = {
    ...record,
    install: { command, exitCode: result.exitCode, durationMs: Math.round(result.durationMs) },
  };
  const tail = result.output.trim().split(/\r?\n/).slice(-5).join(" | ");
  if (result.exitCode !== 0 || result.timedOut) {
    record = await writeSyncRecord(ctx, record);
    await event(ctx, {
      type: "notice",
      step: "risk",
      note: `Sync ${record.n}: ${command} failed (exit ${result.exitCode})${tail ? `: ${tail.slice(0, 300)}` : ""}`,
    });
    return { record, failed: regenerate ? "regenerate_failed" : "install_failed" };
  }

  // Only the lockfile may change; any other modified tracked file is restored.
  const lockfile = LOCKFILES[pm.pm];
  const dirty = (await ctx.d.host.head(ws)).dirtyFiles;
  const tracked = new Set(await ctx.d.host.listFiles(ws));
  const others = dirty.filter((f) => f !== lockfile && tracked.has(f));
  if (others.length > 0) {
    const restore: { path: string; text: string }[] = [];
    for (const path of others) {
      const text = await ctx.d.host.readFileAt(project, head, path);
      if (text !== undefined) restore.push({ path, text });
    }
    await ctx.d.host.resolveMergePaths(ws, restore);
    record = await writeSyncRecord(ctx, record);
    await event(ctx, {
      type: "notice",
      step: "risk",
      note: `Sync ${record.n}: ${command} changed files other than the lockfile (${others.slice(0, 5).join(", ")}); restored`,
    });
    return { record, failed: "regenerate_failed" };
  }
  let synced = head;
  if (regenerate && dirty.includes(lockfile)) {
    const text = await readFile(join(ws.path, ...lockfile.split("/")), "utf8");
    const committed = await ctx.d.host.commitFiles(ws, {
      files: [{ path: lockfile, text }],
      message: "chore: regenerate the lockfile after the sync",
      author: (await commitAuthorFor(ctx, project)).author,
    });
    synced = committed.sha;
  }
  record = await writeSyncRecord(ctx, {
    ...record,
    shared: record.shared.map((s) =>
      s.rule === "lockfile" && s.result !== "refused" ? { ...s, result: "regenerated" } : s,
    ),
    syncedHeadSha: synced,
  });
  return { record };
}

/**
 * Opens the sync round (design 6.4), in this order: `verdict-<round>.json` by `factory`, the
 * code-written build report for a sync with no builder, then the run state (a fresh approval
 * cycle, `workspace.baseSha` at `M`).
 */
export async function openSyncRound(
  ctx: Ctx,
  input: { record: SyncRecord; ws: Workspace; codeBuilt: boolean },
): Promise<void> {
  const { record, ws } = input;
  const { runLog, host } = ctx.d;
  const verdict = VerdictSchema.parse({
    schemaVersion: 1,
    taskId: ctx.task.id,
    round: record.round,
    headSha: record.reviewedHeadSha,
    decision: "changes_requested",
    decidedBy: "factory",
    changes: [{ instruction: SYNC_INSTRUCTIONS[record.kind] }],
    waived: [],
    outOfScope: [],
    reasoning: "The default branch moved after the review; the change was synced with it",
  });
  await runLog.writeJson(ctx.ref, paths.verdict(record.round), verdict, "internal");
  const unitId = `R${record.round}`;
  if (input.codeBuilt) {
    const head = (await host.head(ws)).sha;
    await runLog.writeJson(
      ctx.ref,
      `${paths.build(unitId, 1)}/build-report.json`,
      BuildReportSchema.parse({
        schemaVersion: 1,
        taskId: ctx.task.id,
        incrementId: unitId,
        attempt: 1,
        status: "completed",
        summary: `Synced by the factory: merged ${record.defaultBranch} at ${record.defaultSha}`,
        testsAdded: [],
        criteriaCovered: [],
        scopeQuestions: [],
        branch: ws.branch,
        baseSha: record.defaultSha,
        headShaBefore: record.reviewedHeadSha,
        headShaAfter: head,
        commits: await host.commitsSince(ws, record.reviewedHeadSha),
        filesChanged: await host.changedFiles(ws, record.reviewedHeadSha),
      }),
      "internal",
    );
  }
  const state = await requireRunState(runLog, ctx.ref);
  const workspace = state.workspace ?? ws;
  await writeRunState(runLog, ctx.ref, {
    ...without(state, "lastCiFailure", "blockedFrom"),
    reviewRound: record.round,
    fixRound: record.round,
    attempt: 1,
    cycleBase: record.round,
    syncCount: Math.max(state.syncCount ?? 0, record.n),
    workspace: { ...workspace, baseSha: record.defaultSha },
  });
}

/**
 * Back to the builder (design 6.6): common files, a conflict, a refused combine, or a failed
 * regeneration or install. The merge stays in progress for a conflict or a refusal; otherwise it
 * was concluded by code. The round is opened without a code-written build report, a pending
 * approval of the Operator is dropped, and the task moves `risk -> building`.
 */
async function integrate(
  ctx: Ctx,
  input: {
    record: SyncRecord;
    ws: Workspace;
    product: ProjectVerifyConfig;
    reason: SyncIntegrateReason;
    inProgress: boolean;
  },
): Promise<SyncAnswer> {
  const { ws } = input;
  const record = await writeSyncRecord(ctx, {
    ...input.record,
    kind: "integrate",
    integrateReason: input.record.integrateReason ?? input.reason,
    status: input.inProgress ? "conflicted" : "merged",
    builder: true,
  });
  await recordFailure(ctx, {
    kind: "sync_integrate",
    step: "risk",
    code: record.integrateReason ?? input.reason,
    reason: `sync needs the builder: ${record.integrateReason ?? input.reason}`,
    summary: `Sync ${record.n} needs the builder (${record.integrateReason ?? input.reason}): ${integrateFiles(record).slice(0, 5).join(", ") || "no file listed"}`,
  });
  await dropPendingApproval(ctx);
  await openSyncRound(ctx, { record, ws, codeBuilt: false });
  const files = integrateFiles(record);
  await event(ctx, {
    type: "notice",
    step: "risk",
    note: `Sync ${record.n} needs the builder (${record.integrateReason}): ${files.slice(0, 5).join(", ") || "see the sync record"}`,
    data: { sync: { n: record.n, round: record.round, kind: "integrate", status: record.status } },
  });
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `The default branch changed files this change also touches (${files.slice(0, 3).join(", ") || record.integrateReason}). Back to the builder to integrate; the reviewers look only at what changed.`,
  });
  await moveTask(
    ctx,
    "risk",
    "building",
    `Sync ${record.n} needs the builder (${record.integrateReason}): ${files.slice(0, 3).join(", ") || "see the sync record"}`,
  );
  return { status: "started" };
}

/** The files a sync hands to the builder: conflicts, refused shared files, and common files. */
export function integrateFiles(record: SyncRecord): string[] {
  const refused = record.shared.filter((s) => s.result === "refused").map((s) => s.path);
  return [...new Set([...record.conflicts, ...refused, ...record.common])];
}

/**
 * Removes the Operator's pending approval when the change is going to change (design 6.6, 6.8),
 * with the notice of 9.3. Nothing when there is none.
 */
export async function dropPendingApproval(ctx: Ctx): Promise<void> {
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  if (!state.pendingApproval) return;
  await writeRunState(ctx.d.runLog, ctx.ref, without(state, "pendingApproval"));
  await event(ctx, {
    type: "notice",
    step: "risk",
    note: `The pending approval of ${state.pendingApproval.decidedBy} was dropped: the change is integrated by the builder`,
  });
  await ctx.d.notifier.notify({
    taskId: ctx.task.id,
    level: "info",
    message: `Your approval of ${ctx.task.id} was for the change before it was integrated. It comes back to you after the review. Follow: ${PREFIX} status ${ctx.task.id}`,
  });
}
