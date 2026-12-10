import {
  acceptedInRound,
  type BoundedMedium,
  combineRisk,
  decideGate,
  GATE_BLOCKER_TEXT,
  type GateDecision,
  gateTexts,
  hasOperatorAcceptedFindings,
  type MergeDecision,
  type MergeReadiness,
  type Project,
  RISK_RULES_VERSION,
  type Risk,
  type RiskGateCheck,
  RiskGateCheckSchema,
  type RiskModelResult,
  RiskSchema,
  type RunState,
  readOperatorAccepted,
  type Verdict,
  type Workspace,
} from "@apptoria/core";
import { guardFor, riskClassifierPolicy } from "@apptoria/hooks";
import { riskClassifierCall } from "@apptoria/machines";
import {
  block,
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
import { pendingFeedback } from "../preview/feedback.js";
import {
  assessRisk,
  type ProductRisk,
  type RiskInputs,
  readProductRisk,
  riskSettings,
} from "../risk/assess.js";
import { boundedMediumFor } from "../risk/bounded.js";
import { requireRunState, without, writeRunState } from "../run-state.js";
import { gateSyncField, mergeUnderLock, syncRoundOf, writeSyncRecord } from "../sync/carry.js";
import { brainOnlyMove, syncBeforeGate } from "../sync/sync.js";
import { recordMergeRefused } from "./decision.js";
import { readSpec } from "./load.js";
import { decisionRisk, mergeAndClose } from "./merge.js";
import { paths } from "./paths.js";
import { readReviews, readVerdict } from "./reviewing.js";
import type { Outcome } from "./types.js";

/** The reason recorded when the rules already say high and the model is skipped (6.2 step 5). */
export const RULES_HIGH_REASON = "The rules already classify this change as high";
/** The reason recorded when the Operator decided before classification (7.4). */
export const NOT_RUN_REASON = "The Operator decided before the risk classification ran";
const FAILURE_PREFIX = "Risk classifier step failed";
/** The command the notices name (as in the other notices of the orchestrator). */
const SYNC_PREFIX = "apptoria";

/**
 * Ids of the findings of the verdict's round the Operator accepted (milestone 8 item 14): they are
 * not waivers and never raise the risk.
 */
async function acceptedIdsOf(ctx: Ctx, verdict: Verdict): Promise<Set<string>> {
  const records = await readOperatorAccepted(ctx.d.runLog, ctx.ref);
  if (records.length === 0) return new Set();
  const reviews = Object.values(await readReviews(ctx, verdict.round));
  return new Set([
    ...acceptedInRound(reviews, verdict.round, records).keys(),
    ...records.filter((r) => r.round === verdict.round).map((r) => r.findingId),
  ]);
}

/** `06-risk/risk.json` when it parses. */
export async function readRisk(ctx: Ctx): Promise<Risk | undefined> {
  const parsed = RiskSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, paths.risk));
  return parsed.success ? parsed.data : undefined;
}

/** `06-risk/risk-gate.json` when it parses. */
export async function readGateCheck(ctx: Ctx): Promise<RiskGateCheck | undefined> {
  const parsed = RiskGateCheckSchema.safeParse(
    await ctx.d.runLog.readJson(ctx.ref, paths.riskGate),
  );
  return parsed.success ? parsed.data : undefined;
}

/** Writes `risk.json` and appends the same record to `risks.jsonl`. */
async function writeRisk(ctx: Ctx, risk: Risk): Promise<void> {
  const doc = RiskSchema.parse(risk);
  await ctx.d.runLog.writeJson(ctx.ref, paths.risk, doc, "internal");
  await ctx.d.runLog.appendLine(ctx.ref, paths.risks, JSON.stringify(doc));
}

/**
 * The only writer of the `risk-gate` check (milestone 4 design 4.3): `06-risk/risk-gate.json`
 * and a notice. In phase 2 this is also where the check is posted to the pull request.
 */
export async function recordGate(ctx: Ctx, check: RiskGateCheck): Promise<void> {
  const doc = RiskGateCheckSchema.parse(check);
  await ctx.d.runLog.writeJson(ctx.ref, paths.riskGate, doc, "internal");
  // Milestone 7 design 3.5: every check is kept, so the reviewed head's check survives a sync.
  await ctx.d.runLog.appendLine(ctx.ref, paths.riskGates, JSON.stringify(doc));
  await event(ctx, {
    type: "notice",
    step: "risk",
    note: `Risk gate ${doc.conclusion}: ${doc.title}`,
    data: {
      conclusion: doc.conclusion,
      risk: doc.risk,
      blockers: doc.blockers,
      headSha: doc.headSha,
      ...(doc.sync ? { sync: doc.sync } : {}),
    },
  });
}

/** Builds the check for a gate decision. `title` and `summary` come from the fixed table. */
export function buildCheck(
  ctx: Ctx,
  input: {
    round: number;
    headSha: string;
    baseBranch: string;
    risk: Risk;
    gate: GateDecision;
    /** The sync that made this head (milestone 7 design 3.5). */
    sync?: RiskGateCheck["sync"];
    /** Milestone 8 item 13: the bounded medium check of a medium change. */
    boundedMedium?: BoundedMedium;
  },
): RiskGateCheck {
  const bounded = input.boundedMedium;
  const texts = gateTexts({
    risk: input.risk.final,
    conclusion: input.gate.conclusion,
    blockers: input.gate.blockers,
    ...(bounded && !bounded.eligible && bounded.detail !== undefined
      ? { boundedDetail: bounded.detail }
      : {}),
  });
  return {
    schemaVersion: 1,
    name: "risk-gate",
    taskId: ctx.task.id,
    tenantId: ctx.task.tenantId,
    projectId: ctx.task.projectId,
    round: input.round,
    headSha: input.headSha,
    baseBranch: input.baseBranch,
    status: "completed",
    conclusion: input.gate.conclusion,
    risk: input.risk.final,
    blockers: input.gate.blockers,
    title: texts.title,
    summary: texts.summary,
    completedAt: ctx.d.now().toISOString(),
    ...(bounded ? { boundedMedium: bounded } : {}),
    ...(input.sync ? { sync: input.sync } : {}),
  };
}

/**
 * Automatic merge is on for a task only when the config, the environment, the product, and the
 * task all agree (milestone 4 design 3.5).
 */
export function autoMergeOn(
  ctx: Ctx,
  product: Pick<ProductRisk, "autoMerge">,
  run: Pick<RunState, "autoMerge">,
): boolean {
  return (
    riskSettings(ctx.d.config).autoMerge &&
    !ctx.d.env.autoMergeOff &&
    product.autoMerge !== false &&
    run.autoMerge !== false
  );
}

/**
 * `mergeReadiness` of the reviewed head. A host that cannot answer (the head is not a commit of
 * the repository) counts as not up to date, so nothing merges on its own.
 */
export async function readinessOf(
  ctx: Ctx,
  project: Project,
  headSha: string,
): Promise<MergeReadiness> {
  try {
    return await ctx.d.host.mergeReadiness(project, { headSha });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await event(ctx, { type: "notice", step: "risk", note: `Merge readiness unknown: ${message}` });
    const { defaultBranch, headSha: defaultSha } = await ctx.d.host.inspect(project);
    return { defaultBranch, defaultSha, upToDate: false, alreadyMerged: false, behindBy: 0 };
  }
}

/** True when the worktree is at `headSha` with no uncommitted changes. */
export async function worktreeAt(ctx: Ctx, ws: Workspace, headSha: string): Promise<boolean> {
  const head = await ctx.d.host.head(ws);
  return head.sha === headSha && head.clean;
}

const stripPeriod = (text: string) => text.trim().replace(/[.\s]+$/, "");

/** The first reason for the final level: a rule hit at that level, else the model's first reason. */
export function firstRiskReason(risk: Risk): string {
  const hit = risk.rules.hits.find((h) => h.level === risk.final);
  if (hit) {
    const files = hit.files.slice(0, 3);
    return `${stripPeriod(hit.reason)}${files.length > 0 ? `: ${files.join(", ")}` : ""}`;
  }
  const reason = risk.model.reasons[0];
  return reason !== undefined ? stripPeriod(reason) : "no reason was recorded";
}

/** The cause named in a step failure note, for the short form of the note. */
function failureCause(model: RiskModelResult): string {
  const match = /cause ([a-z_]+)/.exec(model.reasons[0] ?? "");
  return match?.[1] ?? "unknown";
}

/** The note of a task that waits for the Operator after classification (6.2 step 9, 6.4). */
export function riskNote(
  risk: Risk,
  check: Pick<RiskGateCheck, "blockers" | "boundedMedium">,
  branch: string,
  /** Syncs made when the limit stopped another one (milestone 7 design 6.9). */
  syncLimit?: number,
) {
  const tail = `Waiting for your review. Branch ${branch}`;
  if (check.blockers.includes("classifier_unavailable")) {
    const why =
      risk.model.status === "skipped_budget"
        ? `the classifier did not run (${stripPeriod(risk.model.reasons[0] ?? "no budget left")})`
        : `the classifier did not answer (${failureCause(risk.model)})`;
    return `Risk high: ${why}. ${tail}`;
  }
  if (risk.final === "low" || (risk.final === "medium" && check.boundedMedium?.eligible)) {
    const why = check.blockers
      .map((b) =>
        b === "base_moved" && syncLimit !== undefined
          ? `${GATE_BLOCKER_TEXT[b]} (synced ${syncLimit} time${syncLimit === 1 ? "" : "s"} already)`
          : GATE_BLOCKER_TEXT[b],
      )
      .join("; ");
    return `Risk ${risk.final}, not merged automatically: ${why}. ${tail}`;
  }
  // Milestone 8 item 13: a medium change names the bounded condition that failed first.
  const bounded = check.boundedMedium;
  // The rules and levels conditions repeat the first reason, so only the others are named.
  const named = bounded?.failed !== "rules" && bounded?.failed !== "levels";
  if (
    risk.final === "medium" &&
    bounded &&
    !bounded.eligible &&
    bounded.detail !== undefined &&
    named
  ) {
    return `Risk medium: ${firstRiskReason(risk)}. Not merged automatically: ${bounded.detail}. ${tail}`;
  }
  return `Risk ${risk.final}: ${firstRiskReason(risk)}. ${tail}`;
}

/** `round-N/input.json`: what the rules and the model saw. */
async function writeRiskInput(
  ctx: Ctx,
  input: { round: number; headSha: string; ws: Workspace; inputs: RiskInputs; truncated: boolean },
): Promise<void> {
  const { inputs } = input;
  await ctx.d.runLog.writeJson(
    ctx.ref,
    paths.riskInput(input.round),
    {
      schemaVersion: 1,
      taskId: ctx.task.id,
      round: input.round,
      headSha: input.headSha,
      baseSha: input.ws.baseSha,
      files: inputs.input.files,
      stats: statsOf(inputs, input.truncated),
      sensitiveAreas: inputs.input.sensitiveAreas,
      waivedFindings: inputs.input.waivedFindings,
      operatorAcceptedNotWaived: inputs.operatorAcceptedNotWaived,
      criticalGlobs: inputs.product.critical,
      ...(inputs.product.invalid !== undefined
        ? { productConfigProblem: inputs.product.invalid }
        : {}),
      patchChars: inputs.patch.length,
      maxPatchChars: riskSettings(ctx.d.config).maxPatchChars,
    },
    "internal",
  );
}

function statsOf(inputs: RiskInputs, patchTruncated: boolean): Risk["stats"] {
  const files = inputs.input.files;
  return {
    files: files.length,
    additions: files.reduce((sum, f) => sum + f.additions, 0),
    deletions: files.reduce((sum, f) => sum + f.deletions, 0),
    patchTruncated,
  };
}

function riskRecord(
  ctx: Ctx,
  input: {
    round: number;
    headSha: string;
    ws: Workspace;
    inputs: RiskInputs;
    model: RiskModelResult;
    truncated: boolean;
  },
): Risk {
  return combineRisk({
    schemaVersion: 1,
    taskId: ctx.task.id,
    round: input.round,
    headSha: input.headSha,
    baseSha: input.ws.baseSha,
    rulesVersion: RISK_RULES_VERSION,
    rules: input.inputs.rules,
    model: input.model,
    stats: statsOf(input.inputs, input.truncated),
    classifiedAt: ctx.d.now().toISOString(),
  });
}

/**
 * Classifies with the rules only, before or instead of the model (milestone 4 design 7.4: the
 * Operator decided first). Free. Writes `risk.json` with `model: not_run` and a check; automatic
 * merge does not apply to a decision the Operator makes, so the check needs approval.
 */
export async function classifyByRulesOnly(
  ctx: Ctx,
  input: { project: Project; ws: Workspace; verdict: Verdict; round: number },
): Promise<{ risk: Risk; check: RiskGateCheck }> {
  const { project, ws, verdict, round } = input;
  const spec = await readSpec(ctx);
  const head = await ctx.d.host.head(ws);
  const inputs = await assessRisk({
    host: ctx.d.host,
    project,
    ws,
    headSha: head.sha,
    spec,
    verdict,
    config: ctx.d.config,
    operatorAccepted: await acceptedIdsOf(ctx, verdict),
  });
  const model: RiskModelResult = { status: "not_run", reasons: [NOT_RUN_REASON] };
  await writeRiskInput(ctx, { round, headSha: head.sha, ws, inputs, truncated: false });
  const risk = riskRecord(ctx, { round, headSha: head.sha, ws, inputs, model, truncated: false });
  await writeRisk(ctx, risk);
  const readiness = await readinessOf(ctx, project, verdict.headSha);
  const decision = decideGate({
    risk,
    headMatches: head.sha === verdict.headSha && head.clean,
    upToDate: readiness.upToDate,
    autoMerge: false,
    feedbackPending: (await pendingFeedback(ctx)).length > 0,
    operatorAccepted: await hasOperatorAcceptedFindings(ctx.d.runLog, ctx.ref),
  });
  const check = buildCheck(ctx, {
    round,
    headSha: verdict.headSha,
    baseBranch: readiness.defaultBranch,
    risk,
    gate: decision,
  });
  await recordGate(ctx, check);
  return { risk, check };
}

/**
 * The model's part (6.2 step 5). Returns undefined when the daily cap deferred the step: the task
 * keeps its state and the handler runs again later.
 */
async function classifyWithModel(
  ctx: Ctx,
  input: { round: number; headSha: string; ws: Workspace; inputs: RiskInputs },
): Promise<
  { model: RiskModelResult; truncated: boolean; finish?: () => Promise<void> } | undefined
> {
  const settings = riskSettings(ctx.d.config);
  if (input.inputs.rules.level === "high" && settings.skipModelWhenRulesHigh) {
    return {
      model: { status: "skipped_rules_high", reasons: [RULES_HIGH_REASON] },
      truncated: false,
    };
  }
  const allowed = await gate(ctx, "risk", { onTaskLimit: "report", step: "risk" });
  if (!allowed.ok) {
    if (allowed.limit === undefined) return undefined;
    return { model: { status: "skipped_budget", reasons: [allowed.limit] }, truncated: false };
  }
  const { ws } = input;
  const spec = await readSpec(ctx);
  const call = riskClassifierCall({
    task: ctx.task,
    spec,
    round: input.round,
    files: input.inputs.input.files,
    patch: input.inputs.patch,
    maxPatchChars: settings.maxPatchChars,
    criticalGlobs: input.inputs.product.critical,
    brain: await taskBrainView(ctx, ws, "riskClassifier"),
    cwd: ws.path,
    guard: guardFor(riskClassifierPolicy()),
  });
  const folder = paths.riskRound(input.round);
  const { result, denials } = await runStep(ctx, call, {
    folder,
    remainingUsd: allowed.remainingUsd,
  });
  const finish = () => finishStep(ctx, folder, call, result);
  if (result.ok) {
    return {
      model: { status: "classified", level: result.output.level, reasons: result.output.reasons },
      truncated: call.patchTruncated,
      finish,
    };
  }
  if (result.reason === "budget_exceeded") {
    const note = await budgetLimitNote(ctx, "risk");
    return {
      model: { status: "skipped_budget", reasons: [note] },
      truncated: call.patchTruncated,
      finish,
    };
  }
  // A classifier that cannot answer counts as high; the task waits for the Operator instead of
  // being blocked (6.4). The cause, the denials, and the hint are in run.json and the events.
  const note = await recordStepFailure(ctx, FAILURE_PREFIX, call, result, denials);
  return { model: { status: "failed", reasons: [note] }, truncated: call.patchTruncated, finish };
}

/**
 * risk (milestone 4 design 6.2), re-entrant: the rules, then the classifier unless the rules
 * already say high, then the `risk-gate` check. A passing check moves the task to `automerge`;
 * anything else to `human_review`, where it waits for the Operator.
 */
export async function handleRisk(ctx: Ctx): Promise<Outcome> {
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const round = state.reviewRound ?? 1;
  const verdict = await readVerdict(ctx, round);
  if (verdict?.decision !== "approve") {
    await block(ctx, "risk", `No approval verdict for review round ${round}`);
    return "park";
  }
  const { project, ws } = await ensureWorkspace(ctx);
  // Milestone 7 design 13: an approval carried by rule covers only the head the sync made.
  const lastSync = await syncRoundOf(ctx, round - 1);
  if (lastSync?.builder && lastSync.status !== "integrated") {
    // Design 6.7: the integration was reviewed and approved.
    await writeSyncRecord(ctx, {
      ...lastSync,
      status: "integrated",
      finishedAt: ctx.d.now().toISOString(),
    });
  }
  if (verdict.decidedBy === "rule") {
    const record = lastSync;
    if (record && !record.builder && record.syncedHeadSha !== verdict.headSha) {
      await block(
        ctx,
        "risk",
        `The approval of round ${round} was carried to ${verdict.headSha}, not to the head the sync made`,
      );
      return "park";
    }
  }
  // Milestone 7 design 6.1: a moved default branch is synced before the classification.
  const synced = await syncBeforeGate(ctx, { state, verdict, project, ws });
  if (synced.status === "started") return "continue";
  const head = await ctx.d.host.head(ws);
  const headMatches = head.sha === verdict.headSha && head.clean;

  let risk = await readRisk(ctx);
  let product: ProductRisk | undefined;
  let files: RiskInputs["input"]["files"] | undefined;
  const reusable =
    risk !== undefined &&
    risk.round === round &&
    risk.headSha === head.sha &&
    risk.model.status !== "not_run";
  if (!reusable) {
    const spec = await readSpec(ctx);
    const inputs = await assessRisk({
      host: ctx.d.host,
      project,
      ws,
      headSha: head.sha,
      spec,
      verdict,
      config: ctx.d.config,
      operatorAccepted: await acceptedIdsOf(ctx, verdict),
    });
    product = inputs.product;
    files = inputs.input.files;
    const modelPart = await classifyWithModel(ctx, { round, headSha: head.sha, ws, inputs });
    if (!modelPart) return "park";
    await writeRiskInput(ctx, {
      round,
      headSha: head.sha,
      ws,
      inputs,
      truncated: modelPart.truncated,
    });
    risk = riskRecord(ctx, {
      round,
      headSha: head.sha,
      ws,
      inputs,
      model: modelPart.model,
      truncated: modelPart.truncated,
    });
    // Artifacts before metas (the resume ordering rule).
    await writeRisk(ctx, risk);
    await modelPart.finish?.();
  }
  if (!risk) throw new Error(`${ctx.task.id}: no risk classification after the risk step`);
  product ??= await readProductRisk(ctx.d.host, project, ws.baseSha);

  const readiness = await readinessOf(ctx, project, verdict.headSha);
  // Design 6.2 case a': a move only in brain/ counts as up to date.
  const upToDate = readiness.upToDate || synced.status === "brain_only";
  // Milestone 8 item 13: a medium change merges on its own only within the bounds.
  const boundedMedium = await boundedMediumFor(ctx, {
    risk,
    verdict,
    ws,
    state,
    upToDate,
    ...(files ? { files } : {}),
  });
  const decision = decideGate({
    risk,
    headMatches,
    upToDate,
    autoMerge: autoMergeOn(ctx, product, state),
    // Milestone 6 design 9.5: feedback given after the last increment stops an automatic merge.
    feedbackPending: (await pendingFeedback(ctx)).length > 0,
    ...(boundedMedium ? { boundedMedium } : {}),
    // Milestone 8 item 14: a task with an accepted finding never merges on its own.
    operatorAccepted: await hasOperatorAcceptedFindings(ctx.d.runLog, ctx.ref),
  });
  const sync = await gateSyncField(ctx, round, verdict.headSha);
  const check = buildCheck(ctx, {
    round,
    headSha: verdict.headSha,
    baseBranch: readiness.defaultBranch,
    risk,
    gate: decision,
    ...(sync ? { sync } : {}),
    ...(boundedMedium ? { boundedMedium } : {}),
  });
  await recordGate(ctx, check);
  // The default branch moved during the classification: the risk step runs again and syncs.
  if (synced.status === "none" && headMatches && !upToDate && !readiness.alreadyMerged) {
    return "continue";
  }

  if (state.pendingApproval) {
    return settlePendingApproval(ctx, {
      pending: state.pendingApproval,
      round,
      verdict,
      risk,
      check,
      upToDate: upToDate || readiness.alreadyMerged,
      project,
      ws,
      ...(synced.status === "off" && synced.limit !== undefined ? { syncLimit: synced.limit } : {}),
    });
  }

  if (check.conclusion === "success") {
    await moveTask(
      ctx,
      "risk",
      "automerge",
      `Risk ${risk.final}. Merging into ${readiness.defaultBranch} automatically`,
    );
    return "continue";
  }
  const note = riskNote(risk, check, ws.branch, synced.status === "off" ? synced.limit : undefined);
  await moveTask(ctx, "risk", "human_review", note);
  await ctx.d.notifier.notify({ taskId: ctx.task.id, level: "info", message: note });
  return "park";
}

const RISK_RANK: Readonly<Record<Risk["final"], number>> = { low: 0, medium: 1, high: 2 };

/**
 * The Operator approved a change whose default branch moved (milestone 7 design 6.8). After the
 * gate check of the current head: when the head is the one approved, or a sync with no builder
 * made it and its risk is not higher than the approved one (null counts as high), the change
 * merges under that approval, as the Operator, under the product merge lock, with a decision
 * that names both heads. When the risk rose, or the approval does not cover the head, the task
 * waits at `human_review`. The pending approval is removed either way.
 */
async function settlePendingApproval(
  ctx: Ctx,
  input: {
    pending: NonNullable<RunState["pendingApproval"]>;
    round: number;
    verdict: Verdict;
    risk: Risk;
    check: RiskGateCheck;
    upToDate: boolean;
    project: Project;
    ws: Workspace;
    syncLimit?: number;
  },
): Promise<Outcome> {
  const { pending, verdict, risk, check, ws } = input;
  const id = ctx.task.id;
  const drop = async () => {
    const state = await requireRunState(ctx.d.runLog, ctx.ref);
    await writeRunState(ctx.d.runLog, ctx.ref, without(state, "pendingApproval"));
  };
  const toHuman = async (note: string) => {
    await drop();
    await moveTask(ctx, "risk", "human_review", note);
    await ctx.d.notifier.notify({ taskId: id, level: "info", message: note });
    return "park" as const;
  };
  const record = await syncRoundOf(ctx, input.round - 1);
  const carried =
    record !== undefined &&
    !record.builder &&
    record.reviewedHeadSha === pending.reviewedHeadSha &&
    record.syncedHeadSha === verdict.headSha;
  const same = verdict.headSha === pending.reviewedHeadSha;
  if (!carried && !same) {
    return toHuman(riskNote(risk, check, ws.branch, input.syncLimit));
  }
  const approved = pending.risk ?? "high";
  if (carried && RISK_RANK[risk.final] > RISK_RANK[approved]) {
    return toHuman(
      `The risk rose from ${approved} to ${risk.final} after the sync. Your approval was for the change before it. Review: ${SYNC_PREFIX} review ${id}`,
    );
  }
  if (!input.upToDate) return toHuman(riskNote(risk, check, ws.branch, input.syncLimit));

  const decision: MergeDecision = {
    schemaVersion: 1,
    taskId: id,
    decision: "approved",
    decidedBy: pending.decidedBy,
    role: "operator",
    decidedAt: pending.decidedAt,
    headSha: verdict.headSha,
    ...(pending.comments !== undefined ? { comments: pending.comments } : {}),
    ...(carried ? { carriedFromHeadSha: pending.reviewedHeadSha } : {}),
    risk: decisionRisk(risk, check),
  };
  const locked = await mergeUnderLock(ctx, async () => {
    // The default branch may have moved since the check: the task stays at risk and syncs again.
    const fresh = await readinessOf(ctx, input.project, verdict.headSha);
    if (!fresh.upToDate && !fresh.alreadyMerged) {
      const brain = await brainOnlyMove(ctx, {
        project: input.project,
        ws,
        headSha: verdict.headSha,
        defaultSha: fresh.defaultSha,
      });
      if (!brain.brainOnly) return "moved" as const;
    }
    await moveTask(
      ctx,
      "risk",
      "human_review",
      `Approved by ${pending.decidedBy}${carried ? "; carried over the sync" : ""}`,
    );
    return mergeAndClose(ctx, { actor: "operator", from: "human_review", decision });
  });
  if (!locked.acquired) return deferForMergeLock(ctx);
  if (locked.value === "moved") return "continue";
  const merged = locked.value;
  await drop();
  if (merged.status === "refused") {
    await recordMergeRefused(ctx, merged.reason, merged.detail);
    const note = `Approve refused (${merged.reason}): ${merged.detail}`;
    await ctx.d.store.patchTask(ctx.task.tenantId, id, { note });
    await event(ctx, {
      type: "notice",
      note,
      data: { by: pending.decidedBy, reason: merged.reason },
    });
    await ctx.d.notifier.notify({ taskId: id, level: "warn", message: note });
    return "park";
  }
  await ctx.d.notifier.notify({
    taskId: id,
    level: "info",
    message: `Merged under the approval of ${pending.decidedBy}${carried ? ` (approved at ${pending.reviewedHeadSha.slice(0, 12)}, merged after the sync)` : ""} into ${merged.baseBranch} as ${merged.mergeSha.slice(0, 12)}. Nothing was pushed`,
  });
  return "continue";
}

/** The reason of a task deferred because another merge of the product holds the lock (6.11). */
export const MERGE_BUSY_REASON = "another merge of this product is in progress";
const MERGE_BUSY_DEFER_MS = 60_000;

/**
 * The product merge lock was busy for `sync.lockWaitMs` (design 6.11): the task is deferred for
 * 60 seconds with the reason and keeps its state; the runner claims it again after that.
 */
export async function deferForMergeLock(ctx: Ctx): Promise<Outcome> {
  const until = new Date(ctx.d.now().getTime() + MERGE_BUSY_DEFER_MS).toISOString();
  await ctx.d.queue?.defer(ctx.task.tenantId, ctx.task.id, until, MERGE_BUSY_REASON);
  await event(ctx, {
    type: "notice",
    step: "risk",
    note: `Not merged yet: ${MERGE_BUSY_REASON}; tries again after ${until}`,
  });
  return "park";
}
