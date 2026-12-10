import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  LearningSchema,
  type RunLog,
  RunStateSchema,
  shownTitle,
  TERMINAL_STATES,
} from "@apptoria/core";
import {
  type ReviewSummary,
  RUN_PATHS,
  reviewSummary,
  SEVERITY_ORDER,
} from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { feedbackState, localDateTime, type WaitingFeedback } from "./preview-view.js";
import {
  acceptedLines,
  decisionSummary,
  gateSummary,
  modelSummary,
  stripPeriod,
} from "./status.js";
import { parse, requireTaskId, setup, UsageError } from "./task-command.js";
import { readBundle, readSyncRecords, scopedRoundLine, syncLine } from "./turn-view.js";

const USAGE = "apptoria review T-NNNN [--diff] [--json]";

const short = (sha: string | undefined) => (sha ? sha.slice(0, 12) : "unknown");

/** `2 high, 1 low` for a review's findings, most severe first. */
function severities(by: Partial<Record<string, number>>): string {
  return SEVERITY_ORDER.filter((s) => (by[s] ?? 0) > 0)
    .map((s) => `${by[s]} ${s}`)
    .join(", ");
}

/**
 * The `Risk:` block of `apptoria review` (milestone 4 design section 9): the final level, each
 * rule hit with its files, the classifier's answer or why it did not run, and the gate.
 */
export function renderRisk(summary: Pick<ReviewSummary, "risk" | "gate">): string[] {
  const { risk, gate } = summary;
  if (risk === "not_classified") return ["Risk: not classified yet"];
  const lines = [`Risk: ${risk.final}`, `  Rules: ${risk.rules.level}`];
  for (const hit of risk.rules.hits) {
    const files = hit.files.length > 0 ? `: ${hit.files.join(", ")}` : "";
    lines.push(`    ${hit.rule} ${stripPeriod(hit.reason)}${files}`);
  }
  lines.push(`  Model: ${modelSummary(risk.model)}`);
  for (const reason of risk.model.reasons) lines.push(`    ${reason}`);
  if (risk.stats.patchTruncated) lines.push("  The patch sent to the classifier was cut");
  if (gate) {
    const other = gate.headSha !== risk.headSha ? " (for another head)" : "";
    lines.push(`  Gate: ${gateSummary(gate)}${other}`);
  }
  return lines;
}

/** The text of `apptoria review` (design section 7). Internal output for the Operator. */
export function renderReview(
  summary: ReviewSummary,
  prefix: string,
  repo?: string,
  learningNote?: string,
): string[] {
  const { record } = summary;
  const id = record.task.id;
  const lines: string[] = [];
  lines.push(`${id}  ${shownTitle(record.task)}`);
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
  lines.push(...acceptedLines(summary.accepted));
  lines.push(`Backlog: ${summary.backlogCount} items`);
  lines.push(`Spent: $${summary.spentUsd.toFixed(2)} of $${summary.budgetUsd.toFixed(2)}`);
  const waiting = record.state === "risk" || record.state === "human_review";
  if (summary.risk !== "not_classified" || waiting) lines.push(...renderRisk(summary));
  if (summary.decision) {
    const d = summary.decision;
    const who = d.role === "factory" ? "Decision" : "Your decision";
    lines.push(`${who}: ${decisionSummary(d)}`);
  }
  if (record.state === "done" && learningNote) lines.push(`Learning: ${learningNote}`);
  if (waiting) {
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

/** Where `apptoria review` writes the waiting feedback texts for `reject --comments-file`. */
export const FEEDBACK_PENDING_FILE = "previews/feedback-pending.txt";

/**
 * The feedback block of `apptoria review` (milestone 6 design 9.5): each waiting entry and the
 * command that turns them into a fix list. `file` is the path of the texts.
 */
export function renderWaitingFeedback(
  id: string,
  waiting: WaitingFeedback[],
  file: string,
  prefix: string,
): string[] {
  if (waiting.length === 0) return [];
  const lines = [`Feedback on previews not used yet (${waiting.length}):`];
  for (const w of waiting) {
    const text = w.entry.text.replace(/\s+/g, " ").trim();
    const shown = text.length > 200 ? `${text.slice(0, 197)}...` : text;
    lines.push(`  ${w.ref}  ${localDateTime(w.entry.at)}  ${w.entry.by}: "${shown}"`);
  }
  lines.push(
    "It came after the last increment was verified, so no analysis used it and the change does not merge on its own.",
  );
  lines.push(
    `Turn it into changes for the builder: ${prefix} reject ${id} --comments-file "${file}"`,
  );
  lines.push(`Or merge without it: ${prefix} approve ${id}`);
  return lines;
}

/** The texts of the waiting entries, one paragraph each (`reject` makes one change per paragraph). */
export function feedbackPendingText(waiting: WaitingFeedback[]): string {
  return `${waiting.map((w) => w.entry.text.trim()).join("\n\n")}\n`;
}

/**
 * The sync lines of a change that was synced, and the coverage of each scoped review round
 * (milestone 7 design 9.2). Empty for a change that was never synced.
 */
export async function syncReviewLines(
  runLog: Pick<RunLog, "readJson">,
  ref: { tenantId: string; taskId: string },
): Promise<string[]> {
  const run = RunStateSchema.safeParse(
    await runLog.readJson(ref, "run.json").catch(() => undefined),
  );
  if (!run.success) return [];
  const syncs = await readSyncRecords(runLog, ref, run.data);
  const lines = syncs.map(syncLine);
  if (syncs.length === 0) return lines;
  for (let round = 2; round <= (run.data.reviewRound ?? 1); round++) {
    const bundle = await readBundle(runLog, ref, round);
    const line = bundle ? scopedRoundLine(round, bundle) : undefined;
    if (line) lines.push(line);
  }
  return lines;
}

/**
 * `apptoria review T-NNNN [--diff] [--json]` (design section 7): what was built, how it was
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
    const learning = LearningSchema.safeParse(
      await app.runLog
        .readJson({ tenantId: env.tenantId, taskId: id }, RUN_PATHS.learning)
        .catch(() => undefined),
    );
    const note = learning.success ? learning.data.note : undefined;
    const prefix = commandPrefix(io.env);
    for (const line of renderReview(summary, prefix, project?.location, note)) {
      io.out(line);
    }
    for (const line of await syncReviewLines(app.runLog, { tenantId: env.tenantId, taskId: id })) {
      io.out(line);
    }
    if (!TERMINAL_STATES.has(summary.record.state)) {
      const ref = { tenantId: env.tenantId, taskId: id };
      const { waiting } = await feedbackState(app.runLog, ref);
      if (waiting.length > 0) {
        await app.runLog.writeText(
          ref,
          FEEDBACK_PENDING_FILE,
          feedbackPendingText(waiting),
          "internal",
        );
        const file = join(app.runLog.runDir(ref), ...FEEDBACK_PENDING_FILE.split("/"));
        for (const line of renderWaitingFeedback(id, waiting, file, prefix)) io.out(line);
      }
    }
    return 0;
  } finally {
    await app.close();
  }
}
