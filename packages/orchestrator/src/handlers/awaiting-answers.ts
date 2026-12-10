import {
  type Answer,
  AnswerSchema,
  AnswersSchema,
  answersToInterpret,
  InternalQuestionnaireSchema,
  validateAnswers,
} from "@apptoria/core";
import { type Ctx, moveTask } from "../context.js";
import { requireRunState, writeRunState } from "../run-state.js";
import { paths } from "./paths.js";
import type { Outcome } from "./types.js";

async function readQuestionnaire(ctx: Ctx, round: number) {
  const raw = await ctx.d.runLog.readJson(ctx.ref, paths.questionnaireInternal(round));
  if (raw === undefined) throw new Error(`${ctx.task.id} has no questionnaire for round ${round}`);
  return InternalQuestionnaireSchema.parse(raw);
}

/** awaiting_answers: spends nothing; asks through the channel, which may defer. */
export async function handleAwaitingAnswers(ctx: Ctx): Promise<Outcome> {
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const saved = await ctx.d.runLog.readJson(ctx.ref, paths.answers(state.round));
  if (saved !== undefined) {
    // Answers were written before a crash: finish the move.
    const answers = AnswersSchema.parse(saved);
    await finishAnswers(ctx, answers.answers.length, answers.unanswered.length);
    return "continue";
  }
  const questionnaire = await readQuestionnaire(ctx, state.round);
  const reply = await ctx.d.channel.askQuestionnaire({ task: ctx.task, questionnaire });
  if (reply.kind === "deferred") return "park";
  await submitAnswersNow(ctx, reply.answers, reply.unanswered);
  return "continue";
}

/**
 * Validates and records the answers of the current round, then `awaiting_answers -> analyzing`.
 * Unanswered questions become assumption points in the next analysis.
 */
export async function submitAnswersNow(
  ctx: Ctx,
  answers: Answer[],
  unanswered: string[],
): Promise<void> {
  const record = await ctx.d.store.get(ctx.task.tenantId, ctx.task.id);
  if (record?.state !== "awaiting_answers") {
    throw new Error(`${ctx.task.id} is not awaiting answers (state ${record?.state ?? "unknown"})`);
  }
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  const questionnaire = await readQuestionnaire(ctx, state.round);
  const parsed = answers.map((a) => AnswerSchema.safeParse(a));
  const problems = parsed.flatMap((p, i) =>
    p.success ? [] : [`answer ${i + 1}: ${p.error.issues.map((x) => x.message).join(", ")}`],
  );
  problems.push(...validateAnswers(questionnaire.questions, answers, unanswered));
  if (problems.length > 0) throw new Error(`Invalid answers: ${problems.join("; ")}`);
  const doc = AnswersSchema.parse({
    schemaVersion: 1,
    audience: "internal",
    taskId: ctx.task.id,
    round: state.round,
    answers,
    unanswered,
    submittedAt: ctx.d.now().toISOString(),
    // Milestone 8 item 29: free text answers are read by one small call before the next analysis.
    ...(answersToInterpret(answers).length > 0 ? { interpretation: "pending" } : {}),
  });
  await ctx.d.runLog.writeJson(ctx.ref, paths.answers(state.round), doc, "internal");
  await finishAnswers(ctx, answers.length, unanswered.length);
}

async function finishAnswers(ctx: Ctx, answered: number, unanswered: number): Promise<void> {
  const state = await requireRunState(ctx.d.runLog, ctx.ref);
  if (state.roundStatus !== "answered") {
    await writeRunState(ctx.d.runLog, ctx.ref, { ...state, roundStatus: "answered" });
  }
  await moveTask(
    ctx,
    "awaiting_answers",
    "analyzing",
    `round ${state.round}: ${answered} answered, ${unanswered} unanswered`,
  );
}
