import { existsSync } from "node:fs";
import { type ReviewSummary, reviewSummary, SEVERITY_ORDER } from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { parse, requireTaskId, setup, UsageError } from "./task-command.js";

const USAGE = "factory review T-NNNN [--diff] [--json]";

const short = (sha: string | undefined) => (sha ? sha.slice(0, 12) : "unknown");

/** `2 high, 1 low` for a review's findings, most severe first. */
function severities(by: Partial<Record<string, number>>): string {
  return SEVERITY_ORDER.filter((s) => (by[s] ?? 0) > 0)
    .map((s) => `${by[s]} ${s}`)
    .join(", ");
}

/** The text of `factory review` (design section 7). Internal output for the Operator. */
export function renderReview(summary: ReviewSummary, prefix: string, repo?: string): string[] {
  const { record } = summary;
  const id = record.task.id;
  const lines: string[] = [];
  lines.push(`${id}  ${record.task.title}`);
  lines.push(`State: ${record.state}${record.note ? `: ${record.note}` : ""}`);
  if (summary.goal) lines.push(`Goal: ${summary.goal}`);
  for (const criterion of summary.acceptanceCriteria) lines.push(`  ${criterion}`);
  if (summary.branch) {
    lines.push(`Branch: ${summary.branch}`);
    lines.push(`Base: ${summary.baseRef ?? "unknown"} at ${short(summary.baseSha)}`);
    lines.push(
      `Head: ${summary.headSha ? short(summary.headSha) : "the branch is gone (merged or deleted)"}`,
    );
  }
  if (summary.diff) {
    const { files, additions, deletions } = summary.diff;
    lines.push(`Changes: ${files.length} files, +${additions} -${deletions}`);
    for (const f of files) {
      lines.push(`  ${f.status.padEnd(8)} ${f.path}  +${f.additions} -${f.deletions}`);
    }
  }
  if (summary.rounds.length > 0) lines.push("Review rounds:");
  for (const round of summary.rounds) {
    lines.push(`  Round ${round.round}`);
    for (const r of round.reviews) {
      const counts =
        r.findings > 0 ? `${r.findings} findings (${severities(r.bySeverity)})` : "no findings";
      lines.push(`    ${r.reviewer}: ${r.status.replace("_", " ")}, ${counts}`);
    }
    if (round.verdict) {
      const v = round.verdict;
      const changes = v.decision === "changes_requested" ? `, ${v.changes} changes` : "";
      lines.push(`    verdict: ${v.decision} by ${v.decidedBy}${changes}. ${v.reasoning}`);
    }
  }
  lines.push(`Backlog: ${summary.backlogCount} items`);
  lines.push(`Spent: $${summary.spentUsd.toFixed(2)} of $${summary.budgetUsd.toFixed(2)}`);
  if (summary.decision) {
    const d = summary.decision;
    const merge = d.merge
      ? `, merged into ${d.merge.baseBranch} as ${short(d.merge.mergeSha)}`
      : "";
    lines.push(`Your decision: ${d.decision} by ${d.decidedBy} at ${d.decidedAt}${merge}`);
  }
  if (record.state === "risk" || record.state === "human_review") {
    lines.push("Risk: not classified yet (milestone 4). It needs your approval.");
    if (summary.branch && summary.baseSha) {
      const where = repo ? `git -C "${repo}"` : "git";
      lines.push("Inspect it by hand:");
      lines.push(`  ${where} log --oneline ${short(summary.baseSha)}..${summary.branch}`);
      lines.push(`  ${where} diff ${short(summary.baseSha)}...${summary.branch}`);
      lines.push(`  ${prefix} review ${id} --diff`);
    }
    lines.push(`Approve and merge into the default branch: ${prefix} approve ${id}`);
    lines.push(
      `Send it back to the builder: ${prefix} reject ${id} --comments "<what to change>"  (or --comments-file <path>)`,
    );
  }
  if (summary.diff?.patch !== undefined) {
    lines.push("");
    lines.push(summary.diff.patch.trimEnd());
  }
  return lines;
}

/**
 * `factory review T-NNNN [--diff] [--json]` (design section 7): what was built, how it was
 * reviewed, and the decision commands. Read-only: no lease, no lock, no cost.
 */
export async function reviewCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    diff: { type: "boolean" },
    json: { type: "boolean" },
  });
  const id = requireTaskId(positionals, USAGE);
  const { env, app } = await setup(io, false);
  try {
    let summary: ReviewSummary;
    try {
      summary = await reviewSummary(
        { ...app, pathExists: existsSync },
        env.tenantId,
        id,
        values.diff ? { patch: true } : {},
      );
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    if (values.json) {
      io.out(JSON.stringify(summary, null, 2));
      return 0;
    }
    const project = await app.projects.get({
      tenantId: env.tenantId,
      projectId: summary.record.task.projectId,
    });
    for (const line of renderReview(summary, commandPrefix(io.env), project?.location)) {
      io.out(line);
    }
    return 0;
  } finally {
    await app.close();
  }
}
