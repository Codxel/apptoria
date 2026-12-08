import {
  combineRisk,
  decideGate,
  GATE_BLOCKER_TEXT,
  type GateDecision,
  gateTexts,
  type MergeReadiness,
  type Project,
  RISK_RULES_VERSION,
  type Risk,
  type RiskGateCheck,
  RiskGateCheckSchema,
  type RiskModelResult,
  RiskSchema,
  type RunState,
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
import { requireRunState } from "../run-state.js";
import { readSpec } from "./load.js";
import { paths } from "./paths.js";
import { readVerdict } from "./reviewing.js";
import type { Outcome } from "./types.js";

/** The reason recorded when the rules already say high and the model is skipped (6.2 step 5). */
export const RULES_HIGH_REASON = "The rules already classify this change as high";
/** The reason recorded when the Operator decided before classification (7.4). */
export const NOT_RUN_REASON = "The Operator decided before the risk classification ran";
const FAILURE_PREFIX = "Risk classifier step failed";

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
  await event(ctx, {
    type: "notice",
    step: "risk",
    note: `Risk gate ${doc.conclusion}: ${doc.title}`,
    data: {
      conclusion: doc.conclusion,
      risk: doc.risk,
      blockers: doc.blockers,
      headSha: doc.headSha,
    },
  });
}

/** Builds the check for a gate decision. `title` and `summary` come from the fixed table. */
export function buildCheck(
  ctx: Ctx,
  input: { round: number; headSha: string; baseBranch: string; risk: Risk; gate: GateDecision },
): RiskGateCheck {
  const texts = gateTexts({
    risk: input.risk.final,
    conclusion: input.gate.conclusion,
    blockers: input.gate.blockers,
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
export function riskNote(risk: Risk, check: Pick<RiskGateCheck, "blockers">, branch: string) {
  const tail = `Waiting for your review. Branch ${branch}`;
  if (check.blockers.includes("classifier_unavailable")) {
    const why =
      risk.model.status === "skipped_budget"
        ? `the classifier did not run (${stripPeriod(risk.model.reasons[0] ?? "no budget left")})`
        : `the classifier did not answer (${failureCause(risk.model)})`;
    return `Risk high: ${why}. ${tail}`;
  }
  if (risk.final === "low") {
    const why = check.blockers.map((b) => GATE_BLOCKER_TEXT[b]).join("; ");
    return `Risk low, not merged automatically: ${why}. ${tail}`;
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
  const allowed = await gate(ctx, "risk", { onTaskLimit: "report" });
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
  const head = await ctx.d.host.head(ws);
  const headMatches = head.sha === verdict.headSha && head.clean;

  let risk = await readRisk(ctx);
  let product: ProductRisk | undefined;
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
    });
    product = inputs.product;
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
  const decision = decideGate({
    risk,
    headMatches,
    upToDate: readiness.upToDate,
    autoMerge: autoMergeOn(ctx, product, state),
    // Milestone 6 design 9.5: feedback given after the last increment stops an automatic merge.
    feedbackPending: (await pendingFeedback(ctx)).length > 0,
  });
  const check = buildCheck(ctx, {
    round,
    headSha: verdict.headSha,
    baseBranch: readiness.defaultBranch,
    risk,
    gate: decision,
  });
  await recordGate(ctx, check);

  if (check.conclusion === "success") {
    await moveTask(
      ctx,
      "risk",
      "automerge",
      `Risk low. Merging into ${readiness.defaultBranch} automatically`,
    );
    return "continue";
  }
  const note = riskNote(risk, check, ws.branch);
  await moveTask(ctx, "risk", "human_review", note);
  await ctx.d.notifier.notify({ taskId: ctx.task.id, level: "info", message: note });
  return "park";
}
