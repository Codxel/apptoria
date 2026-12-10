import {
  type CiCheck,
  type CommitAuthor,
  CommitAuthorSchema,
  type CommitAuthorSource,
  cleanCommitMessage,
  type Project,
  productFileTraces,
  productTraceInstruction,
  resolveCommitAuthor,
  type Workspace,
} from "@apptoria/core";
import { type Ctx, event } from "./context.js";
import { readTurnProductConfig } from "./turns/enter.js";

/**
 * Milestone 8 package 4: no factory traces in the product. The neutral commit author (item 25),
 * the commit message cleaning (item 24), and the scan of added lines (item 26).
 */

/**
 * The author of every commit the factory and the builder make in this product (item 25): the
 * product's `brain/factory.json` `commitAuthor`, the factory config's `product.commitAuthor`, the
 * product repo's own git identity, then `Developer <dev@localhost>`. Never writes git config.
 */
export async function commitAuthorFor(
  ctx: Pick<Ctx, "d">,
  project: Project,
): Promise<{ author: CommitAuthor; source: CommitAuthorSource }> {
  let product: CommitAuthor | undefined;
  try {
    const read = await readTurnProductConfig(ctx as Ctx, project);
    product = read.config.commitAuthor;
  } catch {
    product = undefined;
  }
  const configured = CommitAuthorSchema.safeParse(ctx.d.config.product?.commitAuthor);
  let repo: CommitAuthor | undefined;
  try {
    const identity = await ctx.d.host.repoIdentity?.(project);
    const parsed = CommitAuthorSchema.safeParse(identity);
    repo = parsed.success ? parsed.data : undefined;
  } catch {
    repo = undefined;
  }
  return resolveCommitAuthor({
    product,
    config: configured.success ? configured.data : undefined,
    repo,
  });
}

/** The message a commit left empty by cleaning gets: the unit's title (item 24). */
export function unitFallbackMessage(
  unit: { kind: "increment"; increment: { title: string } } | { kind: "fix" },
  sync: boolean,
): string {
  if (unit.kind === "increment") return unit.increment.title;
  return sync ? "Integrate the default branch" : "Address review findings";
}

/**
 * Cleans the commit messages of the current unit (item 24): every commit after `sinceSha` whose
 * message carries an agent trailer, a task id, a factory word, or what the leak filter catches
 * is recreated on the task branch with those lines removed, trees unchanged. Returns the
 * problem for the commit check when the messages need cleaning and the branch cannot be
 * rewritten (dirty worktree, a merge commit in the range, or commits another ref holds).
 */
export async function cleanUnitCommits(
  ctx: Ctx,
  input: {
    ws: Workspace;
    sinceSha: string;
    fallback: string;
    author: CommitAuthor;
    unitId: string;
  },
): Promise<{ cleaned: number; problem?: string }> {
  const { host } = ctx.d;
  if (!host.commitMessages || !host.rewriteCommitMessages) return { cleaned: 0 };
  const commits = await host.commitMessages(input.ws, input.sinceSha);
  const messages: Record<string, string> = {};
  const removed: string[] = [];
  let first: (typeof commits)[number] | undefined;
  for (const commit of commits) {
    const clean = cleanCommitMessage(commit.message, {
      fallback: input.fallback,
      extraTerms: ctx.d.internalTerms,
    });
    if (!clean.changed) continue;
    first ??= commit;
    messages[commit.sha] = clean.message;
    removed.push(...clean.removed);
  }
  const count = Object.keys(messages).length;
  if (count === 0 || first === undefined) return { cleaned: 0 };
  // Only the commits from the first one that needs a new message are recreated, so a sync
  // round's merge commit before it stays as it is. A range that is not linear from there (a merge
  // commit to reword, or one after it) is refused by the host and fails the commit check.
  const since = first.parents.length === 1 ? (first.parents[0] as string) : input.sinceSha;
  const head = await host.head(input.ws);
  const result = await host.rewriteCommitMessages(input.ws, {
    sinceSha: since,
    expectedHeadSha: head.sha,
    messages,
    author: input.author,
  });
  if (result.status === "refused") {
    const lines = [...new Set(removed)].slice(0, 5).map((l) => `"${l}"`);
    const how =
      result.reason === "dirty"
        ? "Commit or remove every change so the factory can reword them."
        : "Write every later commit message without these lines.";
    return {
      cleaned: 0,
      problem: `${count} commit message(s) of this unit carry trailers, task ids, or tool names (${lines.join(", ")}), and the factory cannot reword them: ${result.detail}. ${how} Commit messages never carry trailers, task ids, or the names of tools, agents, or the factory.`,
    };
  }
  await event(ctx, {
    type: "commit.cleaned",
    step: "verify",
    note: `Reworded ${count} commit message(s) of ${input.unitId} without factory traces`,
    data: {
      count,
      unit: input.unitId,
      headBefore: head.sha,
      headAfter: result.headSha,
    },
  });
  return { cleaned: count };
}

/**
 * The trace check of a unit (item 26): task ids and the factory's name in the lines the unit
 * added, in every file except `brain/`. A failure goes back to the builder as a fix instruction
 * in the next build attempt; no reviewer runs for it.
 */
export async function traceCheck(
  ctx: Ctx,
  input: { ws: Workspace; sinceSha: string | undefined },
): Promise<CiCheck> {
  const started = Date.now();
  if (input.sinceSha === undefined) {
    return { name: "traces", status: "skipped", durationMs: 0, outputTail: "", reason: "no start" };
  }
  const { patch } = await ctx.d.host.diff(input.ws, input.sinceSha);
  const traces = productFileTraces(patch);
  if (traces.length === 0) {
    return {
      name: "traces",
      status: "passed",
      durationMs: Date.now() - started,
      outputTail: "No task id or tool name in the added lines.",
    };
  }
  const instruction = productTraceInstruction(traces);
  return {
    name: "traces",
    status: "failed",
    durationMs: Date.now() - started,
    // The list is in the reason, which reaches the builder; the tail only counts, so the
    // builder's prompt does not carry it twice.
    outputTail: `${traces.length} task id(s) or tool name(s) in the added lines.`,
    reason: instruction,
  };
}
