import {
  type Analysis,
  AnalysisSchema,
  AnswersSchema,
  type PlanApproval,
  PlanApprovalSchema,
  type Spec,
  SpecSchema,
  type SupervisorAnalyzeOutput,
} from "@apptoria/core";
import type { AnalysisRound } from "@apptoria/machines";
import type { Ctx } from "../context.js";
import { paths } from "./paths.js";

export async function readAnalysis(ctx: Ctx, round: number): Promise<Analysis | undefined> {
  const raw = await ctx.d.runLog.readJson(ctx.ref, paths.analysis(round));
  if (raw === undefined) return undefined;
  return AnalysisSchema.parse(raw);
}

export async function requireAnalysis(ctx: Ctx, round: number): Promise<Analysis> {
  const analysis = await readAnalysis(ctx, round);
  if (!analysis) throw new Error(`${ctx.task.id} has no analysis for round ${round}`);
  return analysis;
}

export function outputOf(analysis: Analysis): SupervisorAnalyzeOutput {
  return {
    summary: analysis.summary,
    points: analysis.points,
    questions: analysis.questions,
    proposeClosing: analysis.proposeClosing,
    ...(analysis.closingNote !== undefined ? { closingNote: analysis.closingNote } : {}),
  };
}

/** Finished rounds before `round`, with their answers, as the Supervisor sees them. */
export async function loadHistory(ctx: Ctx, round: number): Promise<AnalysisRound[]> {
  const history: AnalysisRound[] = [];
  for (let r = 1; r < round; r++) {
    const analysis = await readAnalysis(ctx, r);
    if (!analysis) continue;
    const rawAnswers = await ctx.d.runLog.readJson(ctx.ref, paths.answers(r));
    const answers = rawAnswers === undefined ? undefined : AnswersSchema.parse(rawAnswers);
    history.push({
      round: r,
      output: outputOf(analysis),
      ...(answers ? { answers: answers.answers, unanswered: answers.unanswered } : {}),
    });
  }
  return history;
}

export async function readSpec(ctx: Ctx): Promise<Spec> {
  const raw = await ctx.d.runLog.readJson(ctx.ref, paths.spec);
  if (raw === undefined) throw new Error(`${ctx.task.id} has no spec`);
  return SpecSchema.parse(raw);
}

export async function readApproval(ctx: Ctx): Promise<PlanApproval | undefined> {
  const raw = await ctx.d.runLog.readJson(ctx.ref, paths.approval);
  if (raw === undefined) return undefined;
  const parsed = PlanApprovalSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
