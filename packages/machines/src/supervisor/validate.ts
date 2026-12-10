import {
  applyAdjust,
  applyReduce,
  applyRefresh,
  type BrainEntry,
  type BrainLayer,
  findLeaks,
  frozenIncrementProblems,
  type LeakOptions,
  normalizePlanPath,
  type ScopeRulingOutput,
  type Spec,
  type SupervisorAdjustOutput,
  type SupervisorAnalyzeOutput,
  type SupervisorLightOutput,
  type SupervisorPlanOutput,
  type SupervisorReduceOutput,
  type SupervisorRefreshOutput,
  searchEntries,
  tokenize,
  validateSpec,
} from "@apptoria/core";
import type { AnalysisRound } from "./schema.js";

type BrainExists = (layer: BrainLayer, path: string) => Promise<boolean>;
type Field = { where: string; text: string | undefined };

function fold(text: string): string {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function duplicates(ids: string[]): string[] {
  const seen = new Set<string>();
  const dups = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) dups.add(id);
    seen.add(id);
  }
  return [...dups];
}

function leakErrors(fields: Field[], options: LeakOptions | undefined): string[] {
  const errors: string[] = [];
  for (const { where, text } of fields) {
    if (!text) continue;
    for (const leak of findLeaks(text, options)) {
      errors.push(
        `${where} is client-facing and must not contain internal details (rule ${leak.rule}, matched "${leak.match}")`,
      );
    }
  }
  return errors;
}

/** Checks every brain path once; returns the paths that do not exist. */
async function missingBrainPaths(
  refs: { where: string; layer: BrainLayer; path: string }[],
  brainExists: BrainExists,
): Promise<string[]> {
  const cache = new Map<string, Promise<boolean>>();
  const errors: string[] = [];
  for (const ref of refs) {
    const key = `${ref.layer}:${ref.path}`;
    let exists = cache.get(key);
    if (!exists) {
      exists = brainExists(ref.layer, ref.path);
      cache.set(key, exists);
    }
    if (!(await exists)) {
      errors.push(
        `${ref.where} cites ${ref.layer} brain path ${ref.path}, which does not exist; use an exact path from the brain index`,
      );
    }
  }
  return errors;
}

/**
 * Semantic checks on a Supervisor analysis (design 5.2 step 3). Errors fail the step; warnings
 * (user quotes that cannot be found) are recorded only.
 *
 * `taskDescription` and `feedback` are the requester's own words that `user` quotes are compared
 * with, together with earlier answers. Without `taskDescription`, `leakOptions.requesterText` is
 * used.
 */
export async function validateAnalysis(
  output: SupervisorAnalyzeOutput,
  input: {
    round: number;
    history: AnalysisRound[];
    brainExists: BrainExists;
    leakOptions?: LeakOptions;
    taskDescription?: string;
    feedback?: string;
    /**
     * Decision entries of the product (milestone 5 design 8.4). A question that matches an
     * accepted one gets a warning, never an error.
     */
    settledDecisions?: readonly BrainEntry[];
  },
): Promise<{ errors: string[]; warnings: string[] }> {
  const errors: string[] = [];
  const warnings: string[] = [];
  const earlier = input.history.filter((r) => r.round < input.round);

  // Ids.
  for (const id of duplicates(output.points.map((p) => p.id))) {
    errors.push(`point id ${id} is used more than once`);
  }
  for (const id of duplicates(output.questions.map((q) => q.id))) {
    errors.push(`question id ${id} is used more than once`);
  }

  const earlierQuestionRound = new Map<string, AnalysisRound>();
  const answered = new Map<string, { round: number; question: string }>();
  const unanswered = new Set<string>();
  for (const r of earlier) {
    for (const q of r.output.questions) earlierQuestionRound.set(q.id, r);
    const answeredIds = new Set((r.answers ?? []).map((a) => a.id));
    for (const q of r.output.questions) {
      if (answeredIds.has(q.id)) answered.set(q.id, { round: r.round, question: fold(q.question) });
    }
    for (const id of r.unanswered ?? []) if (!answeredIds.has(id)) unanswered.add(id);
  }

  for (const q of output.questions) {
    const previous = earlierQuestionRound.get(q.id);
    if (previous) {
      errors.push(
        answered.has(q.id)
          ? `question ${q.id} was already asked and answered in round ${previous.round}; never repeat an answered question, ask a new, narrower one with a new id if needed`
          : `question id ${q.id} was already used in round ${previous.round}; new question ids continue after the last one used`,
      );
      continue;
    }
    const text = fold(q.question);
    for (const [id, a] of answered) {
      if (a.question === text) {
        errors.push(
          `question ${q.id} repeats question ${id}, answered in round ${a.round}; use that answer instead`,
        );
      }
    }
  }

  // Question links in both directions.
  const pointsById = new Map(output.points.map((p) => [p.id, p]));
  const questionsById = new Map(output.questions.map((q) => [q.id, q]));
  for (const p of output.points) {
    if (p.source.kind !== "question") continue;
    const q = questionsById.get(p.source.questionId);
    if (!q) {
      errors.push(
        `point ${p.id} references question ${p.source.questionId}, which is not in this output`,
      );
    } else if (!q.point_ids.includes(p.id)) {
      errors.push(`point ${p.id} references question ${q.id}, but ${q.id}.point_ids omits ${p.id}`);
    }
  }
  for (const q of output.questions) {
    for (const pid of q.point_ids) {
      const p = pointsById.get(pid);
      if (!p) {
        errors.push(`question ${q.id} lists point ${pid}, which does not exist`);
      } else if (p.source.kind !== "question" || p.source.questionId !== q.id) {
        errors.push(
          `question ${q.id} lists point ${pid}, but that point's source is not question ${q.id}`,
        );
      }
    }
  }

  // Assumptions and resolutions.
  for (const p of output.points) {
    if (p.source.kind === "assumption") {
      const qid = p.source.questionId;
      if (!earlierQuestionRound.has(qid)) {
        errors.push(
          `point ${p.id} is an assumption for ${qid}, which was not asked in an earlier round`,
        );
      } else if (answered.has(qid)) {
        errors.push(
          `point ${p.id} is an assumption for ${qid}, which was answered; resolve it from the answer`,
        );
      } else if (!unanswered.has(qid)) {
        errors.push(
          `point ${p.id} is an assumption for ${qid}, which was not left unanswered by the requester`,
        );
      }
    }
    if (p.source.kind !== "question" && p.resolution.trim() === "") {
      errors.push(`point ${p.id} has an empty resolution; only question points may leave it empty`);
    }
  }

  // Brain paths.
  const brainRefs: { where: string; layer: BrainLayer; path: string }[] = [];
  for (const p of output.points) {
    if (p.source.kind === "brain") {
      brainRefs.push({ where: `point ${p.id}`, layer: p.source.layer, path: p.source.path });
    }
    if (p.contradictsBrain) {
      brainRefs.push({
        where: `point ${p.id} contradictsBrain`,
        layer: p.contradictsBrain.layer,
        path: p.contradictsBrain.path,
      });
    }
  }
  errors.push(...(await missingBrainPaths(brainRefs, input.brainExists)));

  // Nothing to change: a closing reason, never with questions.
  if (output.nothingToChange !== undefined) {
    if (output.nothingToChange.trim() === "") {
      errors.push("nothingToChange is empty; give the reason, or leave it out when there is work");
    }
    if (output.questions.length > 0) {
      errors.push(
        "nothingToChange is set while questions are asked; ask the questions and leave nothingToChange out",
      );
    }
  }

  // Closing rule.
  if (input.round >= 3 && output.questions.length > 0 && !output.proposeClosing) {
    errors.push(
      `round ${input.round} still has questions, so proposeClosing must be true with an explicit assumption in every if_unanswered`,
    );
  }

  // Leak filter over client-facing fields.
  const fields: Field[] = [
    { where: "summary", text: output.summary },
    { where: "closingNote", text: output.closingNote },
    { where: "nothingToChange", text: output.nothingToChange },
  ];
  for (const p of output.points) {
    fields.push({ where: `point ${p.id} statement`, text: p.statement });
    fields.push({ where: `point ${p.id} resolution`, text: p.resolution });
  }
  for (const q of output.questions) {
    fields.push(
      { where: `question ${q.id} topic`, text: q.topic },
      { where: `question ${q.id} question`, text: q.question },
      { where: `question ${q.id} why_it_matters`, text: q.why_it_matters },
      { where: `question ${q.id} free_text.label`, text: q.free_text.label },
      { where: `question ${q.id} free_text.hint`, text: q.free_text.hint },
      { where: `question ${q.id} if_unanswered`, text: q.if_unanswered },
      ...q.options.map((o) => ({ where: `question ${q.id} option ${o.id}`, text: o.text })),
    );
  }
  errors.push(...leakErrors(fields, input.leakOptions));

  // User quotes: a miss is a warning only (paraphrases would make the step flaky).
  const corpus: string[] = [];
  const description = input.taskDescription ?? input.leakOptions?.requesterText;
  if (description) corpus.push(description);
  if (input.feedback) corpus.push(input.feedback);
  for (const r of earlier) {
    const questions = new Map(r.output.questions.map((q) => [q.id, q]));
    for (const a of r.answers ?? []) {
      if (a.free_text) corpus.push(a.free_text);
      const q = questions.get(a.id);
      for (const s of a.selection) {
        const option = q?.options.find((o) => o.id === s);
        if (option) corpus.push(option.text);
      }
    }
  }
  const folded = corpus.map(fold);
  for (const p of output.points) {
    if (p.source.kind !== "user") continue;
    const quote = fold(p.source.quote);
    if (!folded.some((text) => text.includes(quote))) {
      warnings.push(
        `point ${p.id} quotes "${p.source.quote}", which is not in the task description or earlier answers`,
      );
    }
    const answerTo = p.source.answerTo;
    if (answerTo !== undefined && !answered.has(answerTo)) {
      warnings.push(
        `point ${p.id} quotes an answer to ${answerTo}, which was not answered earlier`,
      );
    }
  }

  warnings.push(...settledWarnings(output, input.settledDecisions ?? []));
  return { errors, warnings };
}

/** Score at or above which a question may already be settled by a decision (design 8.4). */
export const SETTLED_MIN_SCORE = 6;

/**
 * Questions that an accepted decision of the product may already answer (design 8.4): a word
 * search over the accepted project decisions with the question text and its option labels; a
 * hit with a title or tag match and a score of 6 or more. Word matching across languages is
 * unreliable, so this only warns.
 */
export function settledWarnings(
  output: Pick<SupervisorAnalyzeOutput, "questions">,
  decisions: readonly BrainEntry[],
): string[] {
  const accepted = decisions.filter(
    (d) =>
      d.layer === "project" &&
      /^brain\/decisions\//.test(d.path) &&
      /^\s*accepted\b/i.test(d.status ?? ""),
  );
  if (accepted.length === 0) return [];
  const warnings: string[] = [];
  for (const q of output.questions) {
    const query = [q.question, ...q.options.map((o) => o.text)].join(" ");
    const tokens = new Set(tokenize(query));
    const hit = searchEntries(accepted, { query, limit: accepted.length }).results.find((h) => {
      if (h.score < SETTLED_MIN_SCORE) return false;
      const head = [...tokenize(h.title), ...h.tags.flatMap(tokenize)];
      return head.some((t) => tokens.has(t));
    });
    if (hit) warnings.push(`${q.id} may already be settled by ${hit.path}`);
  }
  return warnings;
}

/**
 * Semantic checks on a Supervisor plan: `validateSpec`, `contradictsBrain` paths, and the leak
 * filter over the client-facing text fields.
 */
export async function validatePlan(
  output: SupervisorPlanOutput,
  input: {
    brainExists: BrainExists;
    leakOptions?: LeakOptions;
    /**
     * The increments already built (milestone 6 design 9.3): they must come first and unchanged,
     * and no criterion they list may be removed or reworded.
     */
    frozen?: { increments: Spec["increments"]; criteria: Spec["acceptanceCriteria"] };
  },
): Promise<string[]> {
  const errors = validateSpec(output);
  if (input.frozen && input.frozen.increments.length > 0) {
    errors.push(
      ...frozenIncrementProblems(
        { increments: input.frozen.increments, acceptanceCriteria: input.frozen.criteria },
        output,
        input.frozen.increments.length,
      ),
    );
  }
  errors.push(
    ...(await missingBrainPaths(
      output.contradictsBrain.map((c, i) => ({
        where: `contradictsBrain[${i}]`,
        layer: c.layer,
        path: c.path,
      })),
      input.brainExists,
    )),
  );
  const fields: Field[] = [
    { where: "goal", text: output.goal },
    { where: "stack.name", text: output.stack.name },
    { where: "stack.reason", text: output.stack.reason },
    ...output.scope.map((text, i) => ({ where: `scope[${i}]`, text })),
    ...output.outOfScope.map((text, i) => ({ where: `outOfScope[${i}]`, text })),
    ...output.acceptanceCriteria.map((c) => ({ where: `criterion ${c.id} text`, text: c.text })),
  ];
  for (const inc of output.increments) {
    fields.push({ where: `increment ${inc.id} title`, text: inc.title });
    fields.push({ where: `increment ${inc.id} description`, text: inc.description });
  }
  errors.push(...leakErrors(fields, input.leakOptions));
  errors.push(...affectedFileErrors(output.affectedFiles));
  return errors;
}

/**
 * Semantic checks on a plan refresh (milestone 8 item 12): ids the plan has, the spec rules
 * (captures and screenshot routes), valid plan paths, no scope change, and the leak filter over
 * the new increment descriptions.
 */
export function validateRefresh(
  output: SupervisorRefreshOutput,
  input: { spec: Spec; leakOptions?: LeakOptions },
): string[] {
  const applied = applyRefresh(input.spec, output);
  const errors = [...applied.problems, ...validateSpec(applied.spec)];
  errors.push(...affectedFileErrors(output.affectedFiles));
  errors.push(
    ...leakErrors(
      output.increments.map((inc) => ({
        where: `increment ${inc.id} description`,
        text: inc.description,
      })),
      input.leakOptions,
    ),
  );
  return errors;
}

/**
 * Semantic checks on an adjust (milestone 8 item 20). An answer that asks for the full replan is
 * not checked further. Otherwise: the bounds of `applyAdjust` (at most 2 new increments, built
 * increments unchanged, the spec rules), valid plan paths, and the leak filter over the new
 * client-facing texts.
 */
export function validateAdjust(
  output: SupervisorAdjustOutput,
  input: { spec: Spec; builtCount: number; leakOptions?: LeakOptions },
): string[] {
  if (output.needsFullReplan) return [];
  const applied = applyAdjust(input.spec, output, input.builtCount);
  const errors = [...applied.problems];
  errors.push(...affectedFileErrors(output.affectedFiles));
  const fields: Field[] = [
    ...[...output.newIncrements, ...output.editedIncrements].flatMap((inc) => [
      { where: `increment ${inc.id} title`, text: inc.title },
      { where: `increment ${inc.id} description`, text: inc.description },
    ]),
    ...output.newCriteria.map((c) => ({ where: `criterion ${c.id}`, text: c.text })),
  ];
  errors.push(...leakErrors(fields, input.leakOptions));
  return errors;
}

/**
 * Semantic checks on a scope reduction (decision 0030): every rule of `applyReduce` (built
 * increments frozen, the others only dropped or shrunk, nothing added, the spec rules) and the
 * leak filter over the client-facing texts. The supervisor gets these problems in its one retry.
 */
export function validateReduce(
  output: SupervisorReduceOutput,
  input: { spec: Spec; builtCount: number; leakOptions?: LeakOptions },
): string[] {
  const errors = [...applyReduce(input.spec, output, input.builtCount).problems];
  const fields: Field[] = [
    ...output.increments.flatMap((inc) => [
      { where: `increment ${inc.id} title`, text: inc.title },
      { where: `increment ${inc.id} description`, text: inc.description },
    ]),
    ...output.acceptanceCriteria.map((c) => ({ where: `criterion ${c.id}`, text: c.text })),
    ...output.scope.map((text, i) => ({ where: `scope[${i}]`, text })),
    ...output.outOfScope.map((text, i) => ({ where: `outOfScope[${i}]`, text })),
  ];
  errors.push(...leakErrors(fields, input.leakOptions));
  return errors;
}

/**
 * Semantic checks on a light answer (milestone 8 item 18): the analysis checks of round 1 and
 * the plan checks, each on its half.
 */
export async function validateLight(
  output: SupervisorLightOutput,
  input: Parameters<typeof validateAnalysis>[1] & Parameters<typeof validatePlan>[1],
): Promise<{ errors: string[]; warnings: string[] }> {
  const analysis = await validateAnalysis(output.analysis, input);
  const plan = await validatePlan(output.plan, input);
  return {
    errors: [...analysis.errors.map((e) => `analysis: ${e}`), ...plan.map((e) => `plan: ${e}`)],
    warnings: analysis.warnings,
  };
}

/**
 * Plan paths that can never hold a turn (milestone 7 design 5.1): an invalid path or the
 * repository root, with the path in the message so the Supervisor's retry can fix it. A `brain/`
 * path is not an error; it holds nothing.
 */
function affectedFileErrors(affectedFiles: readonly string[]): string[] {
  const errors: string[] = [];
  affectedFiles.forEach((raw, i) => {
    const n = normalizePlanPath(raw);
    if (n.ok || n.reason === "brain") return;
    errors.push(
      `affectedFiles[${i}] "${raw}": ${n.detail}; use a path from the repository root with forward slashes`,
    );
  });
  return errors;
}

/**
 * Semantic checks on a scope ruling (design 3.7): exactly one ruling per flagged finding, none
 * for anything else, and a backlog note for every `out_of_scope` ruling.
 */
export function validateScopeRuling(
  output: ScopeRulingOutput,
  flaggedIds: readonly string[],
): string[] {
  const errors: string[] = [];
  const flagged = new Set(flaggedIds);
  const counts = new Map<string, number>();
  for (const r of output.rulings) {
    counts.set(r.findingId, (counts.get(r.findingId) ?? 0) + 1);
    if (!flagged.has(r.findingId)) {
      errors.push(`ruling for ${r.findingId}, which is not a flagged finding`);
    }
    if (r.ruling === "out_of_scope" && r.backlog === undefined) {
      errors.push(`ruling for ${r.findingId} is out_of_scope and needs a backlog note`);
    }
  }
  for (const id of flaggedIds) {
    const n = counts.get(id) ?? 0;
    if (n === 0) errors.push(`flagged finding ${id} has no ruling`);
    else if (n > 1) errors.push(`flagged finding ${id} has ${n} rulings; give exactly one`);
  }
  return errors;
}
