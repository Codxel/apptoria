import {
  acceptedInRound,
  acceptedReasoning,
  applyAcceptedToVerdict,
  type BacklogNote,
  BacklogNoteSchema,
  type Finding,
  type OperatorAcceptedFinding,
  type Review,
  type ReviewerKind,
  ReviewerKindSchema,
  type ScopeRuling,
  ScopeRulingSchema,
  type Spec,
  type Verdict,
  type Workspace,
} from "@apptoria/core";
import { approverPolicy, guardFor, supervisorPolicy } from "@apptoria/hooks";
import {
  type AcceptedFindingView,
  approverCall,
  type FlaggedFinding,
  inScopeFindings,
  REVIEWER_MACHINES,
  scopeCall,
} from "@apptoria/machines";
import {
  block,
  brainTools,
  budgetLimitNote,
  type Ctx,
  ensureWorkspace,
  event,
  finishStep,
  gate,
  moveTask,
  runStep,
} from "../context.js";
import { recordStepFailure } from "../failure-note.js";
import { taskBrainView } from "../learning/brain-view.js";
import { recordFailure } from "../learning/failures.js";
import { operatorDecisionViews, readAccepted } from "../operator.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { readSpec } from "./load.js";
import { paths } from "./paths.js";
import { readBundle, readReviews, readVerdict } from "./reviewing.js";
import type { Outcome } from "./types.js";

/** Severities the approver must decide on; below this a rule verdict approves. */
const DECIDE = new Set(["critical", "high", "medium"]);
/** Pending items named in the round-limit note. */
const MAX_PENDING_IN_NOTE = 5;

export const RULE_APPROVE_REASONING = "No in-scope findings of medium severity or above";
const SECURITY_RULE_REASON = "A security finding of severity critical or high is always in scope";
const SCOPE_FAILED_REASON = "The scope step failed, so the finding stays in scope";

type Located = Finding & { reviewer: ReviewerKind };

/** Every finding of the round with its reviewer, in reviewer order. */
function allFindings(reviews: readonly Review[]): Located[] {
  return reviews.flatMap((r) => r.findings.map((f) => ({ ...f, reviewer: r.reviewer })));
}

/** The note of the move to `risk` (milestone 4 design 6.2). */
export function approvedNote(round: number, branch: string): string {
  return `Approved in round ${round}. Classifying risk. Branch ${branch}`;
}

/**
 * True when `round` is the last round of its approval cycle (milestone 3 design 3.4): an
 * Operator change request starts a fresh cycle after `cycleBase`.
 */
export function isLastRoundOfCycle(round: number, cycleBase: number | undefined, max: number) {
  return (round - (cycleBase ?? 0)) % Math.max(1, max) === 0;
}

async function readRuling(ctx: Ctx, round: number): Promise<ScopeRuling | undefined> {
  const parsed = ScopeRulingSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.scopeRuling(round)),
  );
  return parsed.success && parsed.data.round === round ? parsed.data : undefined;
}

/** Finding ids already in `backlog.jsonl`, and its current text. */
async function readBacklog(ctx: Ctx): Promise<{ text: string; ids: Set<string> }> {
  const text = (await ctx.d.runLog.readText(ctx.ref, paths.backlog)) ?? "";
  const ids = new Set<string>();
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = BacklogNoteSchema.safeParse(JSON.parse(line));
      if (parsed.success) ids.add(parsed.data.findingId);
    } catch {
      // A torn line is ignored; the finding is added again.
    }
  }
  return { text, ids };
}

/**
 * Appends backlog notes for findings not already there. The whole file is rewritten through
 * `writeText`, so the write is atomic and the manifest records it as internal.
 */
async function appendBacklog(ctx: Ctx, notes: { note: BacklogNote }[]): Promise<void> {
  if (notes.length === 0) return;
  const current = await readBacklog(ctx);
  const fresh = notes.filter((n) => !current.ids.has(n.note.findingId));
  if (fresh.length === 0) return;
  const head =
    current.text === "" || current.text.endsWith("\n") ? current.text : `${current.text}\n`;
  const lines = fresh.map((n) => JSON.stringify(BacklogNoteSchema.parse(n.note)));
  await ctx.d.runLog.writeText(ctx.ref, paths.backlog, `${head}${lines.join("\n")}\n`, "internal");
  for (const n of fresh) {
    await event(ctx, {
      type: "notice",
      step: "scope",
      note: `Out-of-scope finding ${n.note.findingId} added to the backlog`,
    });
  }
}

/**
 * The scope ruling of the round (design 8.4 approving step 3, rules of 3.7). Returns undefined
 * when the task was blocked by the budget gate.
 */
async function scopeRuling(
  ctx: Ctx,
  input: { round: number; spec: Spec; ws: Workspace; reviews: Review[] },
): Promise<ScopeRuling | undefined> {
  const { round, ws } = input;
  const existing = await readRuling(ctx, round);
  if (existing) return existing;

  const flagged = allFindings(input.reviews).filter((f) => f.scopeChange);
  const rulings: ScopeRuling["rulings"] = [];
  const toSupervisor: FlaggedFinding[] = [];
  for (const f of flagged) {
    if (f.reviewer === "security" && (f.severity === "critical" || f.severity === "high")) {
      rulings.push({
        findingId: f.id,
        ruling: "in_scope",
        reason: SECURITY_RULE_REASON,
        decidedBy: "rule",
      });
    } else {
      toSupervisor.push(f);
    }
  }

  const backlog: { note: BacklogNote }[] = [];
  if (toSupervisor.length > 0) {
    const allowed = await gate(ctx, "approving", { step: "scope" });
    if (!allowed.ok) return undefined;
    const brain = brainTools(ctx, ws);
    const policy = supervisorPolicy({
      readRoots: [ws.path, ctx.d.factoryBrainDir],
      mcpTools: brain.mcpTools,
    });
    const call = scopeCall({
      task: ctx.task,
      spec: input.spec,
      round,
      flagged: toSupervisor,
      brain: await taskBrainView(ctx, ws, "supervisor"),
      cwd: ws.path,
      factoryBrainDir: ctx.d.factoryBrainDir,
      guard: guardFor(policy),
      tools: [...policy.tools],
      toolServers: brain.toolServers,
    });
    const folder = paths.scope(round);
    const { result } = await runStep(ctx, call, { folder, remainingUsd: allowed.remainingUsd });
    await ctx.d.runLog.writeJson(
      ctx.ref,
      paths.scopeInput(round),
      {
        schemaVersion: 1,
        taskId: ctx.task.id,
        round,
        flagged: toSupervisor.map((f) => f.id),
        decidedByRule: rulings.map((r) => r.findingId),
      },
      "internal",
    );
    if (result.ok) {
      const byId = new Map(toSupervisor.map((f) => [f.id, f]));
      for (const r of result.output.rulings) {
        rulings.push({
          findingId: r.findingId,
          ruling: r.ruling,
          reason: r.reason,
          decidedBy: "supervisor",
        });
        const f = byId.get(r.findingId);
        if (r.ruling === "out_of_scope" && r.backlog && f) {
          backlog.push({
            note: {
              schemaVersion: 1,
              at: ctx.d.now().toISOString(),
              taskId: ctx.task.id,
              tenantId: ctx.task.tenantId,
              projectId: ctx.task.projectId,
              round,
              findingId: f.id,
              reviewer: f.reviewer,
              severity: f.severity,
              title: r.backlog.title,
              description: r.backlog.description,
            },
          });
        }
      }
    } else {
      for (const f of toSupervisor) {
        rulings.push({
          findingId: f.id,
          ruling: "in_scope",
          reason: SCOPE_FAILED_REASON,
          decidedBy: "rule",
        });
      }
      await event(ctx, {
        type: "notice",
        step: "scope",
        note: `Scope step failed (${result.reason}); flagged findings stay in scope: ${toSupervisor.map((f) => f.id).join(", ")}`,
      });
    }
    await finishStep(ctx, folder, call, result);
  }

  // The backlog goes first: the ruling does not keep the note text, so a crash before the ruling
  // reruns the scope step, and ids already in the backlog are skipped.
  await appendBacklog(ctx, backlog);
  const ruling: ScopeRuling = { schemaVersion: 1, taskId: ctx.task.id, round, rulings };
  await ctx.d.runLog.writeJson(ctx.ref, paths.scopeRuling(round), ruling, "internal");
  return ruling;
}

/**
 * Decides the verdict of the round (design 8.4 approving steps 2 to 5). Returns undefined when
 * the task was blocked.
 */
async function decide(ctx: Ctx, round: number): Promise<Verdict | undefined> {
  const { runLog } = ctx.d;
  const spec = await readSpec(ctx);
  const { ws } = await ensureWorkspace(ctx);
  const head = await ctx.d.host.head(ws);

  const onDisk = await readReviews(ctx, round);
  const reviews = ReviewerKindSchema.options
    .map((kind) => onDisk[kind])
    .filter((r): r is Review => r !== undefined && r.headSha === head.sha);
  if (reviews.length !== ReviewerKindSchema.options.length) {
    await block(ctx, "approving", `Reviews are missing for round ${round}`);
    return undefined;
  }

  // Milestone 8 design item 4: findings the Operator accepted are closed for the rest of the task.
  const acceptedRecords = await readAccepted(ctx);
  const accepted = acceptedInRound(reviews, round, acceptedRecords);
  const openReviews = withoutFindings(reviews, accepted);
  const ruling = await scopeRuling(ctx, { round, spec, ws, reviews: openReviews });
  if (!ruling) return undefined;
  const outOfScope = ruling.rulings
    .filter((r) => r.ruling === "out_of_scope")
    .map((r) => r.findingId);
  const inScope = inScopeFindings(openReviews, ruling);

  let verdict: Verdict;
  if (!inScope.some((f) => DECIDE.has(f.severity))) {
    const settled = allFindings(reviews)
      .filter((f) => accepted.has(f.id) && DECIDE.has(f.severity))
      .map((f) => f.id);
    verdict = {
      schemaVersion: 1,
      taskId: ctx.task.id,
      round,
      headSha: head.sha,
      decision: "approve",
      decidedBy: "rule",
      changes: [],
      waived: [],
      outOfScope,
      reasoning:
        settled.length > 0
          ? `${RULE_APPROVE_REASONING}. ${acceptedReasoning(settled)}`
          : RULE_APPROVE_REASONING,
    };
    await runLog.writeJson(ctx.ref, paths.verdict(round), verdict, "internal");
    return verdict;
  }

  const allowed = await gate(ctx, "approving", { step: "approver" });
  if (!allowed.ok) return undefined;
  const previousVerdicts: Verdict[] = [];
  for (let n = 1; n < round; n++) {
    const v = await readVerdict(ctx, n);
    if (v) previousVerdicts.push(v);
  }
  const bundle = await readBundle(ctx, round);
  const brain = brainTools(ctx, ws);
  const policy = approverPolicy({ mcpTools: brain.mcpTools });
  const { cycleBase } = await requireRunState(runLog, ctx.ref);
  const operatorDecisions = await operatorDecisionViews(ctx);
  const call = approverCall({
    task: ctx.task,
    spec,
    round,
    maxRounds: ctx.d.config.limits.maxApprovalRounds,
    ...(cycleBase !== undefined ? { cycleBase } : {}),
    reviews: openReviews,
    ruling,
    bundle: { ci: bundle?.ci ?? [] },
    previousVerdicts,
    ...(accepted.size > 0 ? { accepted: acceptedViews(reviews, accepted) } : {}),
    ...(operatorDecisions.length > 0 ? { operatorDecisions } : {}),
    brain: await taskBrainView(ctx, ws, "approver"),
    cwd: ws.path,
    guard: guardFor(policy),
    toolServers: brain.toolServers,
  });
  const folder = paths.approveRound(round);
  const { result, denials } = await runStep(ctx, call, {
    folder,
    remainingUsd: allowed.remainingUsd,
  });
  await runLog.writeJson(
    ctx.ref,
    paths.approverInput(round),
    {
      schemaVersion: 1,
      taskId: ctx.task.id,
      round,
      headSha: head.sha,
      reviews: ReviewerKindSchema.options.map((kind) => paths.review(round, kind)),
      scopeRuling: paths.scopeRuling(round),
      previousVerdicts: previousVerdicts.map((v) => paths.verdict(v.round)),
    },
    "internal",
  );
  if (!result.ok) {
    await finishStep(ctx, folder, call, result);
    const note =
      result.reason === "budget_exceeded"
        ? await budgetLimitNote(ctx, "approving", "approver")
        : await recordStepFailure(ctx, "Approver step failed", call, result, denials);
    await block(ctx, "approving", note);
    return undefined;
  }
  const answered: Verdict = {
    schemaVersion: 1,
    taskId: ctx.task.id,
    round,
    headSha: head.sha,
    decision: result.output.decision,
    decidedBy: "approver",
    changes: result.output.changes,
    waived: result.output.waived.filter((w) => !accepted.has(w.findingId)),
    outOfScope,
    reasoning: result.output.reasoning,
  };
  // Code enforces design item 4: changes for accepted findings are removed after the answer.
  verdict = applyAcceptedToVerdict(answered, accepted);
  if (verdict !== answered) {
    await runLog.writeJson(ctx.ref, paths.verdictBeforeAccepted(round), answered, "internal");
  }
  await runLog.writeJson(ctx.ref, paths.verdict(round), verdict, "internal");
  await finishStep(ctx, folder, call, result);
  if (verdict.decision !== "approve") await recordChangeRequests(ctx, verdict, reviews);
  return verdict;
}

/**
 * One `changes_requested` record per requested change (milestone 5 design 5.1): the reviewer
 * kind, the finding's severity and title.
 */
async function recordChangeRequests(
  ctx: Ctx,
  verdict: Verdict,
  reviews: readonly Review[],
): Promise<void> {
  const byId = new Map(allFindings(reviews).map((f) => [f.id, f] as const));
  for (const change of verdict.changes) {
    const f = change.findingId !== undefined ? byId.get(change.findingId) : undefined;
    const text = f ? `${f.reviewer} ${f.severity}: ${f.title}` : change.instruction;
    await recordFailure(ctx, {
      kind: "changes_requested",
      step: "approve",
      ...(f ? { machine: REVIEWER_MACHINES[f.reviewer] } : { machine: "approver" as const }),
      reason: text,
      summary: `Change requested in round ${verdict.round}: ${text}`,
    });
  }
}

/** `SEC-1 critical Title; ...` for the first pending changes of a verdict. */
async function pendingSummary(ctx: Ctx, verdict: Verdict): Promise<string> {
  const reviews = Object.values(await readReviews(ctx, verdict.round));
  const byId = new Map(reviews.flatMap((r) => r.findings.map((f) => [f.id, f] as const)));
  return verdict.changes
    .slice(0, MAX_PENDING_IN_NOTE)
    .map((c) => {
      const f = c.findingId !== undefined ? byId.get(c.findingId) : undefined;
      return f ? `${f.id} ${f.severity} ${f.title}` : (c.findingId ?? c.instruction);
    })
    .join("; ");
}

/** The reviews without the findings in `ids`. */
function withoutFindings(reviews: readonly Review[], ids: ReadonlyMap<string, unknown>): Review[] {
  if (ids.size === 0) return [...reviews];
  return reviews.map((r) => ({ ...r, findings: r.findings.filter((f) => !ids.has(f.id)) }));
}

/** The accepted findings of the round as the approver sees them. */
function acceptedViews(
  reviews: readonly Review[],
  accepted: ReadonlyMap<string, OperatorAcceptedFinding>,
): AcceptedFindingView[] {
  return allFindings(reviews).flatMap((f) => {
    const record = accepted.get(f.id);
    if (!record) return [];
    return [
      {
        id: f.id,
        reviewer: f.reviewer,
        severity: f.severity,
        title: f.title,
        ...(f.file !== undefined ? { file: f.file } : {}),
        reason: record.reason,
      },
    ];
  });
}

/**
 * A verdict on disk with the changes for findings accepted since it was written removed (design
 * item 4). The first version is kept in `verdict-N.approver.json`.
 */
export async function settleAcceptedVerdict(ctx: Ctx, verdict: Verdict): Promise<Verdict> {
  if (verdict.decision !== "changes_requested") return verdict;
  const records = await readAccepted(ctx);
  if (records.length === 0) return verdict;
  const reviews = Object.values(await readReviews(ctx, verdict.round));
  const settled = applyAcceptedToVerdict(verdict, acceptedInRound(reviews, verdict.round, records));
  if (settled === verdict) return verdict;
  const { runLog } = ctx.d;
  if ((await runLog.readJson(ctx.ref, paths.verdictBeforeAccepted(verdict.round))) === undefined) {
    await runLog.writeJson(
      ctx.ref,
      paths.verdictBeforeAccepted(verdict.round),
      verdict,
      "internal",
    );
  }
  await runLog.writeJson(ctx.ref, paths.verdict(verdict.round), settled, "internal");
  await event(ctx, {
    type: "notice",
    step: "approve",
    note:
      settled.decision === "approve"
        ? `Verdict of round ${verdict.round}: every requested change was accepted by the Operator; approved by rule`
        : `Verdict of round ${verdict.round}: changes accepted by the Operator were removed (${settled.changes.length} left)`,
  });
  return settled;
}

/** approving (milestone 2 design 8.4): scope ruling, verdict, then risk or a fix round. */
export async function handleApproving(ctx: Ctx): Promise<Outcome> {
  const { runLog } = ctx.d;
  const state = await requireRunState(runLog, ctx.ref);
  const round = state.reviewRound ?? 1;

  const onDisk = await readVerdict(ctx, round);
  const verdict = onDisk ? await settleAcceptedVerdict(ctx, onDisk) : await decide(ctx, round);
  if (!verdict) return "park";

  if (verdict.decision === "approve") {
    const { ws } = await ensureWorkspace(ctx);
    const note = approvedNote(round, ws.branch);
    // The same worker classifies right away (milestone 4 design 6.2).
    await moveTask(ctx, "approving", "risk", note);
    return "continue";
  }

  const max = Math.max(1, ctx.d.config.limits.maxApprovalRounds);
  if (!isLastRoundOfCycle(round, state.cycleBase, max)) {
    await writeRunState(runLog, ctx.ref, {
      ...without(state, "lastCiFailure"),
      fixRound: round,
      attempt: 1,
    });
    await moveTask(
      ctx,
      "approving",
      "building",
      `Changes requested in round ${round}: ${verdict.changes.length} items`,
    );
    return "continue";
  }
  await block(
    ctx,
    "approving",
    `${max} review rounds without approval. Pending: ${await pendingSummary(ctx, verdict)}`,
  );
  return "park";
}
