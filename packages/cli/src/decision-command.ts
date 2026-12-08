import { MergeDecisionSchema, RiskSchema } from "@apptoria/core";
import { DECISION_STATES, RUN_PATHS } from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { feedbackState, notUsedLine } from "./preview-view.js";
import {
  continueAndReport,
  EXIT,
  FOREGROUND_OPTION,
  parse,
  readUserFile,
  requireTaskId,
  setup,
  UsageError,
} from "./task-command.js";

const APPROVE_USAGE = 'apptoria approve T-NNNN [--comments "<text>" | --comments-file <path>]';
const REJECT_USAGE =
  'apptoria reject T-NNNN --comments "<text>" | --comments-file <path> [--foreground]';

/** Comments from `--comments` or `--comments-file` (never both). */
async function commentsFrom(values: {
  comments?: string | boolean | undefined;
  "comments-file"?: string | boolean | undefined;
}): Promise<string | undefined> {
  const file = values["comments-file"];
  if (typeof file !== "string") {
    return typeof values.comments === "string" ? values.comments.trim() : undefined;
  }
  if (values.comments !== undefined) {
    throw new UsageError("Use --comments or --comments-file, not both");
  }
  return (await readUserFile(file)).trim();
}

const COMMENT_OPTIONS = {
  comments: { type: "string" },
  "comments-file": { type: "string" },
} as const;

/**
 * `apptoria approve T-NNNN` (design section 7): merges the reviewed change into the product's
 * local default branch with a merge commit, on the Operator's command and at any risk level;
 * never pushes. Prints `Risk: <level>` first (milestone 4 design section 9). Exit 0 merged (the
 * run then continues to `done`), 2 refused with the task unchanged, 1 usage.
 */
export async function approveCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, COMMENT_OPTIONS);
  const id = requireTaskId(positionals, APPROVE_USAGE);
  const comments = await commentsFrom(values);
  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    const prefix = commandPrefix(io.env);
    if (!DECISION_STATES.has(record.state)) {
      throw new UsageError(
        `${id} is not waiting for your review (state ${record.state}). See: ${prefix} status ${id}`,
      );
    }
    // Feedback that came after the last increment does not stop the Operator (design 9.5).
    const { waiting } = await feedbackState(app.runLog, { tenantId: env.tenantId, taskId: id });
    if (waiting.length > 0) io.out(notUsedLine(waiting));
    const result = await app.orchestrator.approveChange(env.tenantId, id, {
      decidedBy: env.operator,
      ...(comments ? { comments } : {}),
    });
    // The level the decision was made under: from the decision record once merged (a task at
    // `risk` is classified by the rules during the approval), else from the classification.
    const ref = { tenantId: env.tenantId, taskId: id };
    const read = (path: string) => app.runLog.readJson(ref, path).catch(() => undefined);
    const decision = MergeDecisionSchema.safeParse(await read(RUN_PATHS.decision));
    const risk = RiskSchema.safeParse(await read(RUN_PATHS.risk));
    const level =
      result.status !== "refused" && decision.success && decision.data.risk
        ? decision.data.risk.final
        : risk.success
          ? risk.data.final
          : undefined;
    if (level) io.out(`Risk: ${level}`);
    if (result.status === "refused") {
      io.err(`Not merged. ${id} stays at ${result.record.state}: ${result.detail}`);
      switch (result.reason) {
        case "dirty":
          io.err(
            "Commit, stash, or discard the modified files in that folder, then approve again.",
          );
          break;
        case "conflict":
          io.err(
            `The default branch moved and conflicts with the task. Send it back: ${prefix} reject ${id} --comments "Resolve the conflict with the default branch"`,
          );
          break;
        case "busy":
          io.err(
            `Another merge of this product is in progress. Approve again in a minute: ${prefix} approve ${id}`,
          );
          break;
        case "branch_moved":
          io.err(
            `The branch changed after the review. Send it back for a fresh review: ${prefix} reject ${id} --comments "<what to change>"`,
          );
          break;
        default:
          io.err(`See: ${prefix} review ${id}`);
      }
      return EXIT.blocked;
    }
    if (result.status === "syncing") {
      // Milestone 7 design 9.2: the default branch moved; the change is synced first.
      const by = result.mergedTasks.length > 0 ? ` by ${result.mergedTasks.join(", ")}` : "";
      io.out(
        `The default branch moved since this change was reviewed (${result.behindBy} commit${result.behindBy === 1 ? "" : "s"}${by}).`,
      );
      io.out(
        "Syncing first. It merges under your approval when the tests pass and the risk is not higher; otherwise it comes back to you.",
      );
      io.out(`Follow: ${prefix} status ${id}`);
      return await continueAndReport(app, io, env.tenantId, id);
    }
    const how = result.status === "already_merged" ? "was already merged" : "is merged";
    io.out(
      `${id} ${how} into ${result.baseBranch} (${result.mergeSha.slice(0, 12)}). Nothing was pushed.`,
    );
    return await continueAndReport(app, io, env.tenantId, id);
  } finally {
    await app.close();
  }
}

/**
 * `apptoria reject T-NNNN --comments "<text>"` (design section 7): sends the reviewed change back
 * to the builder with the Operator's comments, one change per paragraph, then continues the run
 * (handed to the runner, or here with `--foreground`). To discard the work instead: `cancel`.
 */
export async function rejectCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, { ...COMMENT_OPTIONS, ...FOREGROUND_OPTION });
  const id = requireTaskId(positionals, REJECT_USAGE);
  const comments = await commentsFrom(values);
  if (comments === undefined) throw new UsageError(`Missing the comments: ${REJECT_USAGE}`);
  if (!comments) throw new UsageError("Rejecting needs comments (the text or the file is empty)");
  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    if (!DECISION_STATES.has(record.state)) {
      throw new UsageError(
        `${id} is not waiting for your review (state ${record.state}). See: ${commandPrefix(io.env)} status ${id}`,
      );
    }
    const after = await app.orchestrator.rejectChange(env.tenantId, id, {
      decidedBy: env.operator,
      comments,
    });
    io.out(`Sent ${id} back to the builder with your comments (${after.note ?? after.state}).`);
    return await continueAndReport(app, io, env.tenantId, id, {
      foreground: Boolean(values.foreground),
    });
  } finally {
    await app.close();
  }
}
