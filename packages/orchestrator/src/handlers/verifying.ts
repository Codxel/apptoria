import {
  acceptedInRound,
  BuildReportSchema,
  type CiCheck,
  type CiReport,
  CiReportSchema,
  type Spec,
  type SyncRecord,
  type Workspace,
} from "@apptoria/core";
import { writeCost } from "../budget.js";
import { block, type Ctx, ensureWorkspace, event, loadProject, moveTask } from "../context.js";
import { recordFailure } from "../learning/failures.js";
import { readAccepted, readInstructions } from "../operator.js";
import { afterGreen } from "../preview/advance.js";
import {
  cleanUnitCommits,
  commitAuthorFor,
  traceCheck,
  unitFallbackMessage,
} from "../product-traces.js";
import { requireRunState, writeRunState } from "../run-state.js";
import { syncRoundOf } from "../sync/carry.js";
import { discoverVerification } from "../verify/discover.js";
import { runChecks } from "../verify/run-checks.js";
import { isLastAttemptOfCycle } from "./cursor.js";
import { readSpec } from "./load.js";
import { closeNothingToChange } from "./nothing.js";
import { paths } from "./paths.js";
import { readReviews, readVerdict } from "./reviewing.js";
import type { Outcome } from "./types.js";
import { type BuildUnit, currentUnit } from "./unit.js";

export { reviewingNote } from "../preview/advance.js";

/** headShaBefore of the first attempt of this unit, so earlier commits do not count. */
export async function unitStartSha(ctx: Ctx, unitId: string): Promise<string | undefined> {
  const files = await ctx.d.runLog.list(ctx.ref, `02-build/${unitId}-a`);
  let best: { attempt: number; path: string } | undefined;
  for (const path of files) {
    const match = new RegExp(`^02-build/${unitId}-a(\\d+)/input\\.json$`).exec(path);
    if (!match) continue;
    const attempt = Number(match[1]);
    if (!best || attempt < best.attempt) best = { attempt, path };
  }
  if (!best) return undefined;
  const input = (await ctx.d.runLog.readJson(ctx.ref, best.path)) as
    | { headShaBefore?: unknown }
    | undefined;
  return typeof input?.headShaBefore === "string" ? input.headShaBefore : undefined;
}

/**
 * Where the current unit started (milestone 7 design 6.4: a sync round starts at the reviewed
 * head, so the merge counts), the unit's sync record, and the build report of this attempt.
 */
async function unitStart(ctx: Ctx, unit: BuildUnit, attempt: number) {
  const report = BuildReportSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, `${paths.build(unit.id, attempt)}/build-report.json`),
  );
  const sync = unit.kind === "fix" ? await syncRoundOf(ctx, unit.round) : undefined;
  const startSha =
    sync?.reviewedHeadSha ?? (await unitStartSha(ctx, unit.id)) ?? report.data?.headShaBefore;
  return { report, sync, startSha };
}

async function commitCheck(
  ctx: Ctx,
  ws: Workspace,
  unit: BuildUnit,
  start: Awaited<ReturnType<typeof unitStart>>,
  cleanProblem: string | undefined,
): Promise<{ check: CiCheck; headSha: string; noChange?: string }> {
  const started = Date.now();
  const head = await ctx.d.host.head(ws);
  const { report, sync, startSha } = start;
  const commits = startSha ? await ctx.d.host.commitsSince(ws, startSha) : [];
  const problems: string[] = [];
  let noChange: string | undefined;
  if (commits.length === 0) {
    noChange = unit.kind === "fix" && !sync ? await noChangeReason(ctx, unit.round) : undefined;
    if (noChange === undefined) {
      problems.push(
        "No commit since this increment started. Commit your work on the current branch with a Conventional Commit, without trailers, task ids, or tool names.",
      );
    }
  }
  if (!head.clean) {
    problems.push(
      `The working tree is not clean (${head.dirtyFiles.slice(0, 10).join(", ")}). Commit or remove these files.`,
    );
  }
  if (report.success && report.data.status === "failed") {
    problems.push(`The builder did not finish: ${report.data.summary}`);
  }
  // Milestone 8 item 24: messages that need cleaning and could not be reworded.
  if (cleanProblem !== undefined) problems.push(cleanProblem);
  // Milestone 7 design 6.4: a sync round also needs the merge concluded and no markers left.
  if (sync) problems.push(...(await syncCommitProblems(ctx, ws, sync, head.sha)));
  const output = [
    `HEAD ${head.sha}`,
    `${commits.length} commit(s) since ${startSha ?? "the increment start"}`,
    ...commits.map((c) => `${c.sha.slice(0, 12)} ${c.subject}`),
    ...(noChange !== undefined ? [`No change needed: ${noChange}`] : []),
  ].join("\n");
  return {
    headSha: head.sha,
    ...(noChange !== undefined ? { noChange } : {}),
    check: {
      name: "commit",
      status: problems.length === 0 ? "passed" : "failed",
      durationMs: Date.now() - started,
      outputTail: output.slice(-8000),
      ...(problems.length > 0 ? { reason: problems.join(" ") } : {}),
    },
  };
}

/**
 * Why a fix unit with no new commit passes (milestone 8 design item 5), or undefined when it
 * does not: every change the verdict asked for is covered by a finding the Operator accepted or
 * by an Operator decision recorded after that verdict.
 */
export async function noChangeReason(ctx: Ctx, round: number): Promise<string | undefined> {
  const verdict = await readVerdict(ctx, round);
  if (verdict?.decision !== "changes_requested" || verdict.decidedBy === "factory") {
    return undefined;
  }
  const reviews = Object.values(await readReviews(ctx, round));
  const accepted = acceptedInRound(reviews, round, await readAccepted(ctx));
  const decisions = (await readInstructions(ctx)).filter((i) => (i.afterVerdict ?? 0) >= round);
  const byAcceptance: string[] = [];
  let byDecision = 0;
  for (const change of verdict.changes) {
    if (change.findingId !== undefined && accepted.has(change.findingId)) {
      byAcceptance.push(change.findingId);
    } else if (decisions.length > 0) {
      byDecision += 1;
    } else {
      return undefined;
    }
  }
  const parts = [
    ...(byAcceptance.length > 0 ? [`accepted by the Operator: ${byAcceptance.join(", ")}`] : []),
    ...(byDecision > 0
      ? [
          `${byDecision} change(s) settled by the Operator decision of ${decisions.at(-1)?.at.slice(0, 10)}`,
        ]
      : []),
  ];
  return `every change of the verdict of round ${round} is covered (${parts.join("; ")})`;
}

/**
 * Why the task has nothing to review, or undefined: the last increment is built, the builder
 * finished (`completed`), the working tree is clean, and the task branch has no file changed
 * against its base. Only for increments: a fix round that legitimately changes nothing (design
 * item 5) and a sync round keep their own checks.
 */
async function emptyTaskReason(
  ctx: Ctx,
  input: {
    ws: Workspace;
    spec: Spec;
    unit: BuildUnit;
    start: Awaited<ReturnType<typeof unitStart>>;
  },
): Promise<string | undefined> {
  const { ws, spec, unit, start } = input;
  if (unit.kind !== "increment" || unit.index !== spec.increments.length - 1) return undefined;
  if (start.sync !== undefined) return undefined;
  if (!start.report.success || start.report.data.status !== "completed") return undefined;
  const head = await ctx.d.host.head(ws);
  if (!head.clean) return undefined;
  const changed = await ctx.d.host.changedFiles(ws, ws.baseSha);
  if (changed.length > 0) return undefined;
  return `the builder made no change: ${start.report.data.summary}`;
}

/** The three commit-check rules of a sync round (milestone 7 design 6.4), as sentences. */
async function syncCommitProblems(
  ctx: Ctx,
  ws: Workspace,
  sync: SyncRecord,
  headSha: string,
): Promise<string[]> {
  const problems: string[] = [];
  const merge = await ctx.d.host.mergeState(ws, sync.conflicts);
  if (merge.inProgress) {
    problems.push(
      "A merge is still in progress. Resolve every conflict, stage the files with git add, and conclude the merge with git commit.",
    );
  }
  const project = await loadProject(ctx);
  const base = await ctx.d.host
    .mergeBase(project, { a: sync.defaultSha, b: headSha })
    .catch(() => undefined);
  if (base !== sync.defaultSha) {
    problems.push(
      `The default branch at ${sync.defaultSha.slice(0, 12)} is no longer part of this branch: the merge was lost. Do not use git reset, git stash, or git restore --staged while a merge is in progress; the factory starts the merge again on the next attempt.`,
    );
  }
  if (merge.markers.length > 0) {
    problems.push(
      `Conflict markers remain at the start of a line in: ${merge.markers.join(", ")}. Resolve them, then commit.`,
    );
  }
  return problems;
}

function lastLines(check: CiCheck, count = 5): string {
  const lines = check.outputTail.trimEnd().split(/\r?\n/).slice(-count).join(" | ");
  const text = [check.reason, lines].filter(Boolean).join(" ");
  return text.length > 400 ? `${text.slice(0, 397)}...` : text;
}

/** The first line of a failed check's output that names a failure, or its last line. */
export function firstFailingLine(check: Pick<CiCheck, "outputTail" | "reason">): string {
  const lines = check.outputTail
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const named = lines.find((l) => /\b(error|fail(ed|ure)?|not ok|cannot|missing)\b/i.test(l));
  return check.reason ?? named ?? lines.at(-1) ?? "";
}

/** A `verify_failed` record for a failed attempt (milestone 5 design 5.1). */
async function recordVerifyFailure(ctx: Ctx, check: CiCheck): Promise<void> {
  const line = firstFailingLine(check);
  const command = check.command ? ` (${check.command})` : "";
  await recordFailure(ctx, {
    kind: "verify_failed",
    step: "verify",
    reason: `${check.name}${command}: ${line}`,
    summary: `The ${check.name} check failed${command}: ${line}`,
  });
}

/** verifying (design 5.2): commit check plus deterministic lint, types, and test. */
export async function handleVerifying(ctx: Ctx): Promise<Outcome> {
  const { runLog } = ctx.d;
  const state = await requireRunState(runLog, ctx.ref);
  const spec = await readSpec(ctx);
  const unit = currentUnit(spec, state);
  const folder = paths.verify(unit.id, state.attempt);
  const reportPath = `${folder}/ci-report.json`;
  const { project, ws } = await ensureWorkspace(ctx);

  let report: CiReport;
  const existing = CiReportSchema.safeParse(await runLog.readJson(ctx.ref, reportPath));
  if (existing.success) {
    report = existing.data;
  } else {
    const start = await unitStart(ctx, unit, state.attempt);
    // The safety net of the repeat trial (T-0017): the whole task changed no file. No review and
    // no risk gate for an empty change; the task closes with the builder's reason.
    const empty = await emptyTaskReason(ctx, { ws, spec, unit, start });
    if (empty !== undefined) {
      return closeNothingToChange(ctx, "verifying", { reason: empty, source: "builder" });
    }
    // Milestone 8 items 24 and 25: the unit's commit messages lose factory traces first, and a
    // reworded commit keeps the product's neutral author.
    const { author } = await commitAuthorFor(ctx, project);
    const cleaned =
      start.startSha !== undefined
        ? await cleanUnitCommits(ctx, {
            ws,
            sinceSha: start.startSha,
            fallback: unitFallbackMessage(unit, start.sync !== undefined),
            author,
            unitId: unit.id,
          })
        : { cleaned: 0 };
    const commit = await commitCheck(ctx, ws, unit, start, cleaned.problem);
    // Milestone 8 item 26: task ids and the factory name in the lines the unit added. A sync
    // round compares with the default branch it merged, so only this task's lines count.
    const traces = await traceCheck(ctx, {
      ws,
      sinceSha: start.sync?.defaultSha ?? start.startSha,
    });
    const plan = await discoverVerification({
      host: ctx.d.host,
      project,
      workspace: ws,
      pathExists: ctx.d.pathExists,
    });
    for (const problem of plan.problems) {
      await event(ctx, { type: "notice", step: "verify", note: problem });
    }
    const run = await runChecks({ commands: ctx.d.commands, cwd: ws.path, plan });
    for (const [name, log] of Object.entries(run.logs)) {
      await runLog.writeText(ctx.ref, `${folder}/${name}.log`, log, "internal");
    }
    const checks = [commit.check, ...(traces.status === "skipped" ? [] : [traces]), ...run.checks];
    report = CiReportSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      incrementId: unit.id,
      attempt: state.attempt,
      headSha: commit.headSha,
      commandsResolvedFrom: plan.resolvedFrom,
      checks,
      passed: !checks.some((c) => c.status === "failed"),
      ...(commit.noChange !== undefined ? { noChange: true, noChangeReason: commit.noChange } : {}),
    });
    await runLog.writeJson(ctx.ref, reportPath, report, "internal");
    await writeCost(runLog, ctx.ref, ctx.task);
    const failed = report.checks.find((c) => c.status === "failed");
    if (failed) await recordVerifyFailure(ctx, failed);
  }

  if (report.passed) {
    // Milestone 6 design 4.2: a preview when one is due, then the next unit.
    return afterGreen(ctx, { state, spec, unit, report });
  }

  const max = ctx.d.config.limits.maxCiAttempts;
  if (!isLastAttemptOfCycle(state.attempt, max)) {
    await writeRunState(runLog, ctx.ref, {
      ...state,
      attempt: state.attempt + 1,
      lastCiFailure: reportPath,
    });
    await moveTask(ctx, "verifying", "building", `CI failed, attempt ${state.attempt}`);
    return "continue";
  }
  const first = report.checks.find((c) => c.status === "failed") as CiCheck;
  await writeRunState(runLog, ctx.ref, { ...state, lastCiFailure: reportPath });
  await block(ctx, "verifying", `CI failed ${max} times: ${first.name}: ${lastLines(first)}`);
  return "park";
}
