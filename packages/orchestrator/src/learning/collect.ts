import {
  AnswersSchema,
  type BrainEntry,
  classifyFailureRecord,
  type FailureRecord,
  FailureRecordSchema,
  failureWorthLearning,
  InternalQuestionnaireSchema,
  type LearningInput,
  LearningInputSchema,
  type LearningSettings,
  MergeDecisionSchema,
  PlanApprovalSchema,
  ReviewBundleSchema,
  type ReviewerKind,
  ReviewerKindSchema,
  ReviewSchema,
  type Spec,
  SpecSchema,
  searchEntries,
  type Verdict,
  VerdictSchema,
} from "@apptoria/core";
import { clipPatch } from "@apptoria/machines";
import { type Ctx, event } from "../context.js";
import { readAnalysis } from "../handlers/load.js";
import { paths } from "../handlers/paths.js";
import { requireRunState } from "../run-state.js";
import { FAILURES_FILE, failureHistory } from "./failures.js";
import { withRecheckedCode } from "./recheck.js";

/** Related brain entries given to the writer (design 6.2). */
export const RELATED_ENTRIES = 8;

/** Why the task may have something to record (design 6.1). Empty: the model is not called. */
export const LEARNING_SIGNALS = [
  "answers",
  "new_project",
  "contradiction",
  "review_rounds",
  "operator_comments",
  "failures",
] as const;
export type LearningSignal = (typeof LEARNING_SIGNALS)[number];

/** Pure (design 6.1): the reasons a learning input may hold something to record. */
export function learningSignals(input: LearningInput): LearningSignal[] {
  const signals: LearningSignal[] = [];
  const answered = input.questions.some((q) => q.answeredBy !== undefined);
  const refinements = input.operatorComments.some((c) => c.ref.startsWith("plan-"));
  if (answered || refinements) signals.push("answers");
  if (input.task.kind === "new_project") signals.push("new_project");
  if ((input.spec?.contradictions.length ?? 0) > 0) signals.push("contradiction");
  if (input.reviews.length > 1 || input.reviews.some((r) => r.waived.length > 0)) {
    signals.push("review_rounds");
  }
  if (input.operatorComments.length > 0) signals.push("operator_comments");
  if (input.failures.length > 0) signals.push("failures");
  return signals;
}

const PREFIX_KIND: Record<string, ReviewerKind> = {
  SEC: "security",
  UX: "ux",
  UI: "ui",
  CODE: "code",
};

async function readParsed<T>(
  ctx: Ctx,
  path: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
): Promise<T | undefined> {
  const raw = await ctx.d.runLog.readJson(ctx.ref, path);
  if (raw === undefined) return undefined;
  const parsed = schema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

async function readLines<T>(
  ctx: Ctx,
  path: string,
  schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } },
): Promise<T[]> {
  const text = (await ctx.d.runLog.readText(ctx.ref, path)) ?? "";
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    try {
      const parsed = schema.safeParse(JSON.parse(line));
      if (parsed.success) out.push(parsed.data);
    } catch {
      // A torn line is skipped.
    }
  }
  return out;
}

async function questionsOf(ctx: Ctx, rounds: number): Promise<LearningInput["questions"]> {
  const out: LearningInput["questions"] = [];
  for (let r = 1; r <= rounds; r++) {
    const questionnaire = await readParsed(
      ctx,
      paths.questionnaireInternal(r),
      InternalQuestionnaireSchema,
    );
    if (!questionnaire) continue;
    const answers = await readParsed(ctx, paths.answers(r), AnswersSchema);
    for (const q of questionnaire.questions) {
      const answer = answers?.answers.find((a) => a.id === q.id);
      const ref = `R${r}/${q.id}`;
      if (answer) {
        const free = answer.free_text?.trim();
        out.push({
          ref,
          text: q.question,
          selected: answer.selection.map((id) => q.options.find((o) => o.id === id)?.text ?? id),
          ...(free ? { freeText: free } : {}),
          answeredBy: answer.answered_by,
        });
      } else {
        out.push({ ref, text: q.question, selected: [], assumption: q.if_unanswered });
      }
    }
  }
  return out;
}

async function specOf(ctx: Ctx, rounds: number): Promise<LearningInput["spec"]> {
  const spec: Spec | undefined = await readParsed(ctx, paths.spec, SpecSchema);
  if (!spec) return undefined;
  const contradictions = spec.contradictsBrain.map((c) => `${c.layer} ${c.path}: ${c.explanation}`);
  for (let r = 1; r <= rounds; r++) {
    const analysis = await readAnalysis(ctx, r).catch(() => undefined);
    for (const p of analysis?.points ?? []) {
      const c = p.contradictsBrain;
      if (!c) continue;
      const line = `${c.layer} ${c.path}: ${c.explanation}`;
      if (!contradictions.includes(line)) contradictions.push(line);
    }
  }
  return {
    goal: spec.goal,
    stack: `${spec.stack.name}: ${spec.stack.reason}`,
    scope: spec.scope,
    outOfScope: spec.outOfScope,
    acceptanceCriteria: spec.acceptanceCriteria.map((c) => ({ ref: c.id, text: c.text })),
    sensitiveAreas: spec.sensitiveAreas,
    contradictions,
  };
}

async function reviewsOf(
  ctx: Ctx,
  rounds: number,
): Promise<{ reviews: LearningInput["reviews"]; rejects: Verdict[] }> {
  const reviews: LearningInput["reviews"] = [];
  const rejects: Verdict[] = [];
  for (let n = 1; n <= rounds; n++) {
    const verdict = await readParsed(ctx, paths.verdict(n), VerdictSchema);
    if (!verdict) continue;
    if (verdict.decidedBy === "operator") {
      rejects.push(verdict);
      reviews.push({
        round: n,
        decision: verdict.decision,
        decidedBy: "operator",
        changes: [],
        waived: [],
      });
      continue;
    }
    const owner = new Map<string, { reviewer: ReviewerKind; title: string }>();
    for (const kind of ReviewerKindSchema.options) {
      const review = await readParsed(ctx, paths.review(n, kind), ReviewSchema);
      for (const f of review?.findings ?? []) owner.set(f.id, { reviewer: kind, title: f.title });
    }
    const who = (findingId: string) =>
      owner.get(findingId) ?? {
        reviewer: PREFIX_KIND[findingId.split("-")[0] ?? ""] ?? "approver",
        title: findingId,
      };
    reviews.push({
      round: n,
      decision: verdict.decision,
      decidedBy: verdict.decidedBy,
      changes: verdict.changes.map((c, i) => {
        const id = c.findingId ?? `C${i + 1}`;
        const found = c.findingId
          ? who(c.findingId)
          : { reviewer: "approver", title: c.instruction };
        return {
          ref: `R${n}/${found.reviewer}/${id}`,
          reviewer: found.reviewer,
          title: found.title,
          instruction: c.instruction,
        };
      }),
      waived: verdict.waived.map((w) => {
        const found = who(w.findingId);
        return {
          ref: `R${n}/${found.reviewer}/${w.findingId}`,
          reviewer: found.reviewer,
          title: found.title,
        };
      }),
    });
  }
  return { reviews, rejects };
}

async function operatorCommentsOf(ctx: Ctx): Promise<LearningInput["operatorComments"]> {
  const out: LearningInput["operatorComments"] = [];
  const approvals = await readLines(ctx, paths.approvals, PlanApprovalSchema);
  let plan = 0;
  for (const a of approvals) {
    const text = a.comments?.trim();
    if (a.role !== "operator" || !text) continue;
    plan += 1;
    out.push({ ref: `plan-${plan}`, text });
  }
  const decisions = await readLines(ctx, paths.decisions, MergeDecisionSchema);
  let reject = 0;
  let approve: string | undefined;
  for (const d of decisions) {
    const text = d.comments?.trim();
    if (d.role !== "operator" || !text) continue;
    if (d.decision === "changes_requested") {
      reject += 1;
      out.push({ ref: `reject-${reject}`, text });
    } else if (d.decision === "approved") {
      approve = text;
    }
  }
  if (approve !== undefined) out.push({ ref: "approve", text: approve });
  return out;
}

/** Refused attempts behind a record: its grouped denials, or 1. */
function attempts(record: Pick<FailureRecord, "denied">): number {
  const n = record.denied.reduce((sum, d) => sum + d.count, 0);
  return Math.max(1, n);
}

/**
 * Guidance records worth an entry (design 5.2), oldest first, at most `maxFailuresInInput`. From
 * the failure store when there is one (records of the product no learning step consumed yet),
 * else from this task's `failures.jsonl`. The class is computed again from the history.
 * "Records in the product" counts refused attempts, so two refusals grouped in one record count
 * as two.
 */
export async function guidanceFailures(
  ctx: Ctx,
  settings: Pick<LearningSettings, "maxFailuresInInput" | "guidanceRepeat" | "defectRepeatTasks">,
): Promise<FailureRecord[]> {
  const store = ctx.d.failures;
  let candidates: FailureRecord[];
  let all: FailureRecord[];
  const history = new Map<string, Awaited<ReturnType<typeof failureHistory>>>();
  let fromStore = false;
  candidates = [];
  all = [];
  if (store) {
    try {
      const ref = { tenantId: ctx.task.tenantId, projectId: ctx.task.projectId };
      candidates = await store.pendingGuidance(ref, settings.maxFailuresInInput * 5);
      all = await store.list(ctx.task.tenantId, { projectId: ctx.task.projectId });
      for (const r of candidates) {
        if (!history.has(r.signature)) {
          history.set(r.signature, await failureHistory(store, r, { stored: true }));
        }
      }
      fromStore = true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await event(ctx, { type: "notice", note: `Failure index not read: ${message}` }).catch(
        () => undefined,
      );
      history.clear();
    }
  }
  if (!fromStore) {
    all = await readLines(ctx, FAILURES_FILE, FailureRecordSchema);
    candidates = all.filter((r) => r.class === "guidance");
  }
  const out: FailureRecord[] = [];
  for (const record of candidates) {
    const h = history.get(record.signature);
    // Milestone 8 item 34: a refusal the current rules allow is a factory defect, never a lesson.
    const classified = classifyFailureRecord(withRecheckedCode(record), h, {
      defectRepeatTasks: settings.defectRepeatTasks,
    });
    const current = { ...record, class: classified.class, classRule: classified.rule };
    const same = all.filter((r) => r.signature === record.signature);
    const stepFailed = all.some(
      (r) =>
        r.kind === "step_failed" &&
        r.taskId === record.taskId &&
        r.step === record.step &&
        r.machine === record.machine,
    );
    const worth = failureWorthLearning(current, {
      recordsInProduct: same.reduce((sum, r) => sum + attempts(r), 0),
      stepFailed,
      guidanceRepeat: settings.guidanceRepeat,
    });
    if (worth) out.push(current);
    if (out.length >= settings.maxFailuresInInput) break;
  }
  return out;
}

/** The change of the last review round: files with statistics and the clipped patch. */
async function changeOf(
  ctx: Ctx,
  round: number,
  maxPatchChars: number,
): Promise<LearningInput["change"]> {
  for (let n = round; n >= 1; n--) {
    const bundle = await readParsed(ctx, paths.reviewBundle(n), ReviewBundleSchema);
    if (!bundle) continue;
    const patch = (await ctx.d.runLog.readText(ctx.ref, paths.reviewDiff(n))) ?? "";
    const clipped = clipPatch(patch, maxPatchChars);
    return {
      files: bundle.files.map((f) => ({
        path: f.path,
        status: f.status,
        additions: f.additions,
        deletions: f.deletions,
      })),
      patch: clipped.patch,
      patchTruncated: clipped.patchTruncated,
    };
  }
  return { files: [], patch: "", patchTruncated: false };
}

/**
 * The learning input of a merged task (design 6.2), built by code from the run folder and the
 * failure store. `related` is empty: the handler fills it from the brain at the default branch
 * tip with `relatedEntries`, once it knows the writer will run.
 */
export async function collectLearningInput(
  ctx: Ctx,
  settings: LearningSettings,
): Promise<{ input: LearningInput; failures: FailureRecord[] }> {
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const reviewRounds = Math.max(state.reviewRound ?? 1, 1);
  let lastRound = reviewRounds;
  // Fix rounds after an Operator rejection add verdicts past reviewRound in rare reruns.
  while ((await ctx.d.runLog.readJson(ctx.ref, paths.verdict(lastRound + 1))) !== undefined) {
    lastRound += 1;
  }
  const { reviews } = await reviewsOf(ctx, lastRound);
  const failures = await guidanceFailures(ctx, settings);
  const spec = await specOf(ctx, state.round);
  const input: LearningInput = {
    schemaVersion: 1,
    taskId: ctx.task.id,
    task: {
      id: ctx.task.id,
      kind: ctx.task.kind,
      title: ctx.task.title,
      description: ctx.task.description,
      language: ctx.task.language,
    },
    questions: await questionsOf(ctx, state.round),
    ...(spec ? { spec } : {}),
    reviews,
    operatorComments: await operatorCommentsOf(ctx),
    failures: failures.map((f) => {
      const first = f.denied[0];
      return {
        id: f.id,
        kind: f.kind,
        ...(f.machine !== undefined ? { machine: f.machine } : {}),
        ...(first ? { tool: first.tool, ruleId: first.ruleId } : {}),
        count: attempts(f),
        summary: f.summary,
        signature: f.signature,
      };
    }),
    change: await changeOf(ctx, lastRound, settings.maxPatchChars),
    related: [],
  };
  return { input: LearningInputSchema.parse(input), failures };
}

/** The best matches of the brain for the task title, the questions, and the failures (6.2). */
export function relatedEntries(
  input: LearningInput,
  entries: readonly BrainEntry[],
): LearningInput["related"] {
  const query = [
    input.task.title,
    ...input.questions.map((q) => q.text),
    ...input.failures.map((f) => f.summary),
  ].join(" ");
  return searchEntries(entries, { query, limit: RELATED_ENTRIES }).results.map((hit) => ({
    path: hit.path,
    layer: hit.layer,
    title: hit.title,
    status: hit.status ?? "",
  }));
}
