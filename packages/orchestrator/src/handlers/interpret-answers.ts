import {
  type Answer,
  AnswersSchema,
  answersToInterpret,
  InternalQuestionnaireSchema,
  type Workspace,
} from "@apptoria/core";
import { guardFor, noToolsPolicy } from "@apptoria/hooks";
import {
  answerInterpretationCall,
  cheapestTextMachine,
  validateAnswerInterpretation,
} from "@apptoria/machines";
import { type Ctx, event, finishStep, gate, runStep } from "../context.js";
import { recordFailure } from "../learning/failures.js";
import { paths } from "./paths.js";

/**
 * Milestone 8 item 29: reads the free text answers of a round with one small model call before
 * the next analysis. The call returns the options each answer chooses and the requester's own
 * words, which bind; the Supervisor then sees both, and the words win over the option text. No
 * call when every answer is an option letter or empty. A failed call leaves the text as written
 * (the Supervisor reads it) and is recorded; it never blocks the task. Returns false only when the
 * budget gate blocked the task.
 */
export async function interpretAnswers(ctx: Ctx, ws: Workspace, round: number): Promise<boolean> {
  const raw = await ctx.d.runLog.readJson(ctx.ref, paths.answers(round));
  if (raw === undefined) return true;
  const doc = AnswersSchema.parse(raw);
  if (doc.interpretation !== "pending") return true;
  const pending = answersToInterpret(doc.answers);
  const save = async (answers: Answer[], status: "done" | "failed") => {
    await ctx.d.runLog.writeJson(
      ctx.ref,
      paths.answers(round),
      AnswersSchema.parse({ ...doc, answers, interpretation: status }),
      "internal",
    );
  };
  if (pending.length === 0) {
    await save(doc.answers, "done");
    return true;
  }
  const allowed = await gate(ctx, "analyzing", { step: "answer" });
  if (!allowed.ok) return false;
  const questionnaire = InternalQuestionnaireSchema.parse(
    await ctx.d.runLog.readJson(ctx.ref, paths.questionnaireInternal(round)),
  );
  const answers = pending.map((a) => ({ id: a.id, text: a.free_text as string }));
  const call = answerInterpretationCall({
    task: ctx.task,
    machine: cheapestTextMachine(ctx.d.config),
    round,
    questions: questionnaire.questions,
    answers,
    cwd: ws.path,
    guard: guardFor(noToolsPolicy()),
    validate: (output) =>
      validateAnswerInterpretation(output, { questions: questionnaire.questions, answers }),
  });
  const folder = paths.answersStep(round);
  const { result, denials } = await runStep(ctx, call, {
    folder,
    remainingUsd: allowed.remainingUsd,
  });
  await finishStep(ctx, folder, call, result);
  if (!result.ok) {
    await recordFailure(ctx, {
      kind: "step_failed",
      step: call.step,
      machine: call.machine,
      cause: result.cause,
      ...(result.reason !== "validation" ? { result: result.reason } : {}),
      denied: denials,
      reason: result.errors[0] ?? result.reason,
      summary: `Answer interpretation failed (${result.reason}, cause ${result.cause}): ${result.errors[0] ?? ""}`,
    });
    await save(doc.answers, "failed");
    await event(ctx, {
      type: "notice",
      step: "analyze",
      note: `Round ${round}: the answers in your own words could not be read by the small model call (${result.reason}); the Supervisor reads them as written.`,
    });
    return true;
  }
  const byId = new Map(result.output.answers.map((e) => [e.id, e]));
  const types = new Map(questionnaire.questions.map((q) => [q.id, q.type]));
  const merged = doc.answers.map((a): Answer => {
    const read = byId.get(a.id);
    if (!read || !pending.includes(a)) return a;
    const ids = types.get(a.id) === "single" ? read.option_ids.slice(0, 1) : read.option_ids;
    return { ...a, selection: [...new Set(ids)], instruction: read.instruction.trim() };
  });
  await save(merged, "done");
  const chosen = merged.filter((a) => a.instruction !== undefined);
  await event(ctx, {
    type: "notice",
    step: "analyze",
    note: `Round ${round}: read ${chosen.length} answer(s) in your own words (${chosen
      .map((a) => `${a.id}: ${a.selection.length > 0 ? a.selection.join(", ") : "no option"}`)
      .join("; ")}); your words bind over the option text.`,
  });
  return true;
}
