import {
  BuildReportSchema,
  type CiCheck,
  type CiReport,
  CiReportSchema,
  type Workspace,
} from "@apptoria/core";
import { writeCost } from "../budget.js";
import { block, type Ctx, ensureWorkspace, event, moveTask } from "../context.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { discoverVerification } from "../verify/discover.js";
import { runChecks } from "../verify/run-checks.js";
import { currentIncrement } from "./building.js";
import { isLastAttemptOfCycle } from "./cursor.js";
import { readSpec } from "./load.js";
import { paths } from "./paths.js";
import type { Outcome } from "./types.js";

export function reviewingNote(branch: string): string {
  return `Verified. Ready for review (reviewers arrive in milestone 2). Branch ${branch}`;
}

/** headShaBefore of the first attempt of this increment, so earlier commits do not count. */
async function incrementStartSha(ctx: Ctx, incrementId: string): Promise<string | undefined> {
  const files = await ctx.d.runLog.list(ctx.ref, `02-build/${incrementId}-a`);
  let best: { attempt: number; path: string } | undefined;
  for (const path of files) {
    const match = new RegExp(`^02-build/${incrementId}-a(\\d+)/input\\.json$`).exec(path);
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

async function commitCheck(
  ctx: Ctx,
  ws: Workspace,
  incrementId: string,
  attempt: number,
): Promise<{ check: CiCheck; headSha: string }> {
  const started = Date.now();
  const head = await ctx.d.host.head(ws);
  const report = BuildReportSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, `${paths.build(incrementId, attempt)}/build-report.json`),
  );
  const startSha = (await incrementStartSha(ctx, incrementId)) ?? report.data?.headShaBefore;
  const commits = startSha ? await ctx.d.host.commitsSince(ws, startSha) : [];
  const problems: string[] = [];
  if (commits.length === 0) {
    problems.push(
      "No commit since this increment started. Commit your work on the current branch with a Conventional Commit that includes the task id.",
    );
  }
  if (!head.clean) {
    problems.push(
      `The working tree is not clean (${head.dirtyFiles.slice(0, 10).join(", ")}). Commit or remove these files.`,
    );
  }
  if (report.success && report.data.status === "failed") {
    problems.push(`The builder did not finish: ${report.data.summary}`);
  }
  const output = [
    `HEAD ${head.sha}`,
    `${commits.length} commit(s) since ${startSha ?? "the increment start"}`,
    ...commits.map((c) => `${c.sha.slice(0, 12)} ${c.subject}`),
  ].join("\n");
  return {
    headSha: head.sha,
    check: {
      name: "commit",
      status: problems.length === 0 ? "passed" : "failed",
      durationMs: Date.now() - started,
      outputTail: output.slice(-8000),
      ...(problems.length > 0 ? { reason: problems.join(" ") } : {}),
    },
  };
}

function lastLines(check: CiCheck, count = 5): string {
  const lines = check.outputTail.trimEnd().split(/\r?\n/).slice(-count).join(" | ");
  const text = [check.reason, lines].filter(Boolean).join(" ");
  return text.length > 400 ? `${text.slice(0, 397)}...` : text;
}

/** verifying (design 5.2): commit check plus deterministic lint, types, and test. */
export async function handleVerifying(ctx: Ctx): Promise<Outcome> {
  const { runLog } = ctx.d;
  const state = await requireRunState(runLog, ctx.ref);
  const spec = await readSpec(ctx);
  const increment = currentIncrement(spec, state.incrementIndex);
  const folder = paths.verify(increment.id, state.attempt);
  const reportPath = `${folder}/ci-report.json`;
  const { project, ws } = await ensureWorkspace(ctx);

  let report: CiReport;
  const existing = CiReportSchema.safeParse(await runLog.readJson(ctx.ref, reportPath));
  if (existing.success) {
    report = existing.data;
  } else {
    const commit = await commitCheck(ctx, ws, increment.id, state.attempt);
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
    const checks = [commit.check, ...run.checks];
    report = CiReportSchema.parse({
      schemaVersion: 1,
      taskId: ctx.task.id,
      incrementId: increment.id,
      attempt: state.attempt,
      headSha: commit.headSha,
      commandsResolvedFrom: plan.resolvedFrom,
      checks,
      passed: !checks.some((c) => c.status === "failed"),
    });
    await runLog.writeJson(ctx.ref, reportPath, report, "internal");
    await writeCost(runLog, ctx.ref, ctx.task);
  }

  if (report.passed) {
    if (state.incrementIndex + 1 < spec.increments.length) {
      await writeRunState(runLog, ctx.ref, {
        ...without(state, "lastCiFailure"),
        incrementIndex: state.incrementIndex + 1,
        attempt: 1,
      });
      await moveTask(ctx, "verifying", "building", `increment ${increment.id} green`);
      return "continue";
    }
    const note = reviewingNote(ws.branch);
    await moveTask(ctx, "verifying", "reviewing", note);
    await ctx.d.notifier.notify({ taskId: ctx.task.id, level: "info", message: note });
    return "park";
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
