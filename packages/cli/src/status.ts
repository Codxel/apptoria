import {
  type CostSummary,
  type FailureClass,
  GATE_BLOCKER_TEXT,
  type Learning,
  type Lease,
  type LeaseHistoryEntry,
  type MergeDecision,
  type OperatorAcceptedFinding,
  type ProposedEntry,
  type Review,
  type Risk,
  type RiskGateCheck,
  type RiskModelResult,
  type RunEvent,
  type RunnerInfo,
  type RunState,
  SeveritySchema,
  type StepMeta,
  shownTitle,
  TASK_STATES,
  type TaskRecord,
  type TaskState,
  type Verdict,
} from "@apptoria/core";
import { isRunnable } from "@apptoria/orchestrator";
import { type RiskMark, riskMarker } from "./hints.js";
import {
  renderWaitingForTurn,
  type WaitingTurn,
  waitersSuffix,
  waitsBehindText,
} from "./turn-view.js";

/** Per-task extras from the run folder, when `run.json` exists. */
export type StatusDetails = Map<
  string,
  {
    spentUsd?: number;
    branch?: string;
    risk?: RiskMark;
    /**
     * Milestone 8 item 31: the brain entries of the task that still wait, from the index, for
     * example `1 decision`; empty when none wait. Undefined when unknown.
     */
    brainWaiting?: string;
  }
>;

/** Longest line of a wrapped note before it continues on the next line. */
const WRAP_WIDTH = 100;

/**
 * Milestone 8 item 31: a long text in full, wrapped at word boundaries to lines of at most
 * `width` characters (a longer word stays whole), every line after the first indented.
 */
export function wrapText(text: string, width = WRAP_WIDTH, indent = "    "): string[] {
  const words = text.split(/\s+/).filter((w) => w !== "");
  const lines: string[] = [];
  let line = "";
  for (const word of words) {
    const prefix = lines.length === 0 ? "" : indent;
    if (line !== "" && prefix.length + line.length + 1 + word.length > width) {
      lines.push(`${prefix}${line}`);
      line = word;
    } else {
      line = line === "" ? word : `${line} ${word}`;
    }
  }
  if (line !== "") lines.push(`${lines.length === 0 ? "" : indent}${line}`);
  return lines;
}

const BRAIN_WAIT_NOTE = /(; )?([^;]*?)\bwaits? for your approval: (\S*\s*)brain show (T-\d+)/;

/**
 * Milestone 8 item 31: the note shown for a task, with what is true now. A task that waits for a
 * turn says whom it waits behind and for which files from the live line (the stored note can name
 * an earlier blocker); a merged task says how many brain entries still wait, from the index.
 */
export function liveNote(
  record: TaskRecord,
  live: {
    turns?: readonly WaitingTurn[];
    stateOf?: (taskId: string) => TaskState | undefined;
    brainWaiting?: string;
  },
): string | undefined {
  const note = record.note;
  if (record.state === "awaiting_turn" && live.turns) {
    const blocker = live.turns.find((w) => w.claim.taskId === record.task.id)?.blockers[0];
    if (blocker)
      return `Waits for its turn ${waitsBehindText(blocker, live.stateOf?.(blocker.taskId))}`;
  }
  if (note && live.brainWaiting !== undefined) {
    const match = BRAIN_WAIT_NOTE.exec(note);
    if (match) {
      const waiting = live.brainWaiting;
      if (waiting === "") {
        const cut = note.replace(BRAIN_WAIT_NOTE, "").replace(/;\s*$/, "");
        return cut === "Merged" ? "Merged; no brain entry waits" : cut;
      }
      const verb = /^1 /.test(waiting) && !waiting.includes(",") ? "waits" : "wait";
      return note.replace(
        BRAIN_WAIT_NOTE,
        `${match[1] ?? ""}${waiting} ${verb} for your approval: ${match[3] ?? ""}brain show ${match[4]}`,
      );
    }
  }
  return note;
}

/** What the board knows about the runner and the live leases (design 6.3). */
export type RunnerBoard = {
  /** The live runner, if any. */
  runner?: RunnerInfo;
  leases: Lease[];
  now: Date;
  /** Previews the live runner serves, and the most it serves at once (milestone 6 design 11.2). */
  previews?: { running: number; max: number };
  /** Tasks that wait for a turn on files, with their blockers (milestone 7 design 9.2). */
  turns?: WaitingTurn[];
};

/** States in the closing "Waiting for you" block; `risk` only for a manual task (`waitsForOperator`). */
const WAITING_FOR_OPERATOR: ReadonlySet<TaskState> = new Set([
  "awaiting_answers",
  "plan_review",
  "human_review",
  "blocked",
]);

/**
 * Whether the task waits for the Operator (milestone 4 design section 9): a task at `risk` does
 * only when it is not handed to the runner (a milestone 3 task, or one parked by hand).
 */
export function waitsForOperator(record: TaskRecord): boolean {
  if (record.state === "risk") return record.dispatch !== "runner";
  return WAITING_FOR_OPERATOR.has(record.state);
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local time as `YYYY-MM-DD HH:MM` (milestone 8 item 31: one format; `now` is kept for callers). */
export function shortTime(iso: string, _now?: Date): string {
  return localTime(iso);
}

/**
 * Milestone 8 item 31: every time `status` and `runner status` show, in local time and one
 * format, `YYYY-MM-DD HH:MM`.
 */
export function localTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** The `Runner:` header line of `apptoria status`. */
export function renderRunnerLine(board: RunnerBoard, prefix = "apptoria"): string {
  const { runner } = board;
  if (!runner) return `Runner: not running. Start it with: ${prefix} runner start`;
  const previews = board.previews
    ? `, previews: ${board.previews.running} of ${board.previews.max}`
    : "";
  return `Runner: running (pid ${runner.pid}, ${board.leases.length} of ${runner.slots} slots, since ${shortTime(runner.startedAt, board.now)}${previews})`;
}

/** `[running]`, `[queued for the runner]`, or `[waits until 00:00: <reason>]`; empty if none. */
export function taskMarker(record: TaskRecord, board: RunnerBoard): string {
  if (board.leases.some((l) => l.taskId === record.task.id)) return "[running]";
  if (record.dispatch !== "runner" || !isRunnable(record.state)) return "";
  if (record.notBefore && Date.parse(record.notBefore) > board.now.getTime()) {
    const reason = record.waitReason ? `: ${record.waitReason}` : "";
    return `[waits until ${shortTime(record.notBefore, board.now)}${reason}]`;
  }
  return "[queued for the runner]";
}

/**
 * Renders the task board shown by `apptoria status`. Pure, so it is easy to test. With `board`,
 * each task gets its runner marker and a closing "Waiting for you" block lists every task that
 * waits on the Operator with its next command (`hints`).
 */
export function renderStatus(
  records: TaskRecord[],
  details: StatusDetails = new Map(),
  prefix = "apptoria",
  board?: RunnerBoard,
  hints: (record: TaskRecord) => string[] = () => [],
): string {
  if (records.length === 0) {
    return `No tasks yet. Create one with: ${prefix} task "<description>" --repo <path>`;
  }
  const byState = new Map<TaskState, TaskRecord[]>();
  for (const record of records) {
    const list = byState.get(record.state) ?? [];
    list.push(record);
    byState.set(record.state, list);
  }
  const lines: string[] = [];
  const states = new Map(records.map((r) => [r.task.id, r.state]));
  for (const state of TASK_STATES) {
    const list = byState.get(state);
    if (!list) continue;
    lines.push(`${state} (${list.length})`);
    for (const record of list) {
      const { task } = record;
      const extra = details.get(task.id);
      const note = liveNote(record, {
        ...(board?.turns ? { turns: board.turns } : {}),
        stateOf: (id) => states.get(id),
        ...(extra?.brainWaiting !== undefined ? { brainWaiting: extra.brainWaiting } : {}),
      });
      const spent =
        extra?.spentUsd !== undefined
          ? `  $${extra.spentUsd.toFixed(2)} of $${task.budgetUsd.toFixed(2)}`
          : "";
      const branch = extra?.branch ? `  ${extra.branch}` : "";
      const marker = board ? taskMarker(record, board) : "";
      const head = `  ${task.id}  ${task.projectId}  ${shownTitle(task)}${spent}${branch}${marker ? `  ${marker}` : ""}`;
      // Milestone 8 item 31: a long note (a question, a block) in full, wrapped below the task.
      if (note && head.length + note.length + 4 > WRAP_WIDTH) {
        lines.push(head, ...wrapText(`[${note}]`, WRAP_WIDTH - 6, "").map((l) => `      ${l}`));
      } else {
        lines.push(`${head}${note ? `  [${note}]` : ""}`);
      }
    }
  }
  if (board) {
    const waiting = records.filter(waitsForOperator);
    if (waiting.length > 0) {
      lines.push("", `Waiting for you (${waiting.length})`);
      for (const record of waiting) {
        // Milestone 8 item 31: the hints read the live note, not a stale one.
        const extra = details.get(record.task.id);
        const note = liveNote(record, {
          ...(board.turns ? { turns: board.turns } : {}),
          stateOf: (id) => states.get(id),
          ...(extra?.brainWaiting !== undefined ? { brainWaiting: extra.brainWaiting } : {}),
        });
        const shown = note === undefined ? record : { ...record, note };
        const next = hints(shown)[0] ?? `Details: ${prefix} status ${record.task.id}`;
        const risk = details.get(record.task.id)?.risk;
        const mark = record.state === "human_review" && risk ? `${riskMarker(risk)}  ` : "";
        const waiters = waitersSuffix(record.task.id, board.turns ?? []);
        lines.push(`  ${record.task.id}  ${record.state}  ${mark}${next}${waiters}`);
      }
    }
    lines.push(...renderWaitingForTurn(board.turns ?? [], (id) => states.get(id), board.now));
  }
  return lines.join("\n");
}

/** Refused tool calls of one step, by tool and rule. */
export type DeniedGroup = { step: string; tool: string; ruleId: string; count: number };

/** What `apptoria status T-NNNN` shows (design 8.7). */
export type TaskDetail = {
  record: TaskRecord;
  run?: RunState;
  cost?: CostSummary;
  denied: DeniedGroup[];
  /** Reviews of the current review round on disk. */
  reviews?: Review[];
  /** The latest verdict on disk. */
  verdict?: Verdict;
  /** Lines in `backlog.jsonl` (out-of-scope findings). */
  backlogCount?: number;
  /** Findings the Operator accepted (milestone 8 design item 4). */
  accepted?: OperatorAcceptedFinding[];
  /** The task's latest leases, newest first (design 6.3). */
  leases?: LeaseHistoryEntry[];
  /** Consecutive runs with no clean exit; shown when above zero. */
  abandonCount?: number;
  /** `06-risk/risk.json`, `risk-gate.json`, and `decision.json` (milestone 4 design section 9). */
  risk?: Risk;
  gate?: RiskGateCheck;
  decision?: MergeDecision;
  /** The latest notice that the product's merge hooks could not be installed. */
  mergeGateNotice?: string;
  /** `07-learning/learning.json` and the entries of `proposal.json` (milestone 5 section 11). */
  learning?: Learning;
  entries?: ProposedEntry[];
  /** The task's failure records (`failures.jsonl`) by class, as recorded. */
  failureClasses?: Partial<Record<FailureClass, number>>;
  /** The preview mode, one line per preview, and the feedback line (milestone 6 design 11.2). */
  /** `planned`: milestone 8 item 35, for example `previews: after part 2 and at the end`. */
  previews?: { mode: string; lines: string[]; feedback: string; planned?: string };
  /** Expected files, the turn, the build start, syncs (milestone 7 design 9.2), after `Branch:`. */
  turnLines?: string[];
};

/** The text without its closing period. */
export const stripPeriod = (text: string) => text.trim().replace(/\.+$/, "");

/** What the classifier said, or why it did not run, in one line (no reasons). */
export function modelSummary(model: RiskModelResult): string {
  switch (model.status) {
    case "classified":
      return model.level ?? "high";
    case "skipped_rules_high":
      return "not run, the rules already say high";
    case "skipped_budget":
      return "not run, no budget left (counts as high)";
    case "failed":
      return "did not answer (counts as high)";
    default:
      return "not run, decided before classification";
  }
}

/** `success`, or `action_required: <each blocker in words>`. */
export function gateSummary(
  gate: Pick<RiskGateCheck, "conclusion" | "blockers"> &
    Pick<Partial<RiskGateCheck>, "boundedMedium">,
): string {
  const bounded = gate.boundedMedium;
  if (gate.conclusion === "success") {
    return bounded?.eligible ? "success (medium risk within the bounds)" : "success";
  }
  const words = gate.blockers.map((b) =>
    // Milestone 8 item 13: the bounded condition that failed first, as in "2 review rounds".
    b === "risk_medium" && bounded && !bounded.eligible && bounded.detail !== undefined
      ? `${GATE_BLOCKER_TEXT[b]}, ${bounded.detail}`
      : GATE_BLOCKER_TEXT[b],
  );
  return `action_required: ${words.join("; ")}`;
}

/** Who decided about the change and, when merged, where it went. */
export function decisionSummary(d: MergeDecision): string {
  const risk = d.risk ? `, risk ${d.risk.final}` : "";
  const merge = d.merge
    ? `, merged into ${d.merge.baseBranch} as ${d.merge.mergeSha.slice(0, 12)}`
    : "";
  // Milestone 7 design 6.8: an approval carried over a sync names the head the Operator approved.
  const carried = d.carriedFromHeadSha
    ? `, approved at ${d.carriedFromHeadSha.slice(0, 12)} and carried over the sync`
    : "";
  return `${d.decision} by ${d.decidedBy}${risk} at ${localTime(d.decidedAt)}${carried}${merge}`;
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** Renders the detail view of one task. Pure; `hints` are the next-step lines, if any. */
/**
 * The findings the Operator accepted, each with its reason (milestone 8 design item 4), for
 * `status` and `review`. Empty when there is none.
 */
export function acceptedLines(accepted: readonly OperatorAcceptedFinding[]): string[] {
  if (accepted.length === 0) return [];
  const lines = [`Accepted by you (${accepted.length}):`];
  for (const a of accepted) {
    const what = [a.severity, a.reviewer, a.title].filter(Boolean).join(" ");
    lines.push(
      `  ${a.findingId} (round ${a.round})${what ? ` ${what}` : ""}: "${a.reason}" (${a.acceptedBy}, ${localTime(a.acceptedAt)})`,
    );
  }
  return lines;
}

export function renderTaskDetail(detail: TaskDetail, hints: string[] = []): string {
  const { task, state, note, updatedAt } = detail.record;
  const { run, cost } = detail;
  const lines = [
    `${task.id}  ${task.projectId}  ${shownTitle(task)}`,
    // Milestone 8 item 32: the original title stays visible when the plan gave another.
    ...(task.displayTitle !== undefined ? [`Task title: ${task.title}`] : []),
    // Milestone 8 item 31: the note in full, wrapped; the time in local time.
    ...wrapText(`State: ${state}${note ? `: ${note}` : ""}  (since ${localTime(updatedAt)})`),
    `Kind: ${task.kind}, language ${task.language}, requested by ${task.requestedBy}`,
  ];
  if (run) {
    const plan = run.planVersion > 0 ? `, plan v${run.planVersion}` : "";
    lines.push(`Analysis round: ${run.round}${plan}`);
    if (run.workspace) lines.push(`Branch: ${run.workspace.branch}`);
  }
  if (detail.turnLines) lines.push(...detail.turnLines);
  if (run?.reviewRound !== undefined) {
    lines.push(`Review round: ${run.reviewRound}`);
  }
  if (detail.previews) {
    const p = detail.previews;
    lines.push(`Previews: ${p.mode}${p.lines.length === 0 ? ", none yet" : ""}`);
    if (p.planned) lines.push(`  ${p.planned}`);
    lines.push(...p.lines);
    if (p.lines.length > 0) lines.push(p.feedback);
  }
  if (detail.reviews && detail.reviews.length > 0) {
    lines.push("Reviews:");
    for (const review of detail.reviews) lines.push(`  ${renderReviewLine(review)}`);
  }
  if (detail.verdict) {
    const v = detail.verdict;
    const changes =
      v.decision === "changes_requested"
        ? `, ${v.changes.length} change${v.changes.length === 1 ? "" : "s"}`
        : "";
    lines.push(`Last verdict: round ${v.round}, ${v.decision} by ${v.decidedBy}${changes}`);
  }
  lines.push(...acceptedLines(detail.accepted ?? []));
  if (detail.backlogCount !== undefined && detail.backlogCount > 0) {
    lines.push(`Backlog notes: ${detail.backlogCount}`);
  }
  if (detail.risk) {
    const r = detail.risk;
    lines.push(`Risk: ${r.final} (rules ${r.rules.level}, model ${modelSummary(r.model)})`);
  }
  if (detail.gate) lines.push(`Risk gate: ${gateSummary(detail.gate)}`);
  if (detail.decision) lines.push(`Decision: ${decisionSummary(detail.decision)}`);
  if (detail.mergeGateNotice) lines.push(`Merge hooks: ${detail.mergeGateNotice}`);
  if (detail.learning) {
    lines.push(`Learning: ${detail.learning.status}: ${detail.learning.note}`);
  }
  if (detail.entries && detail.entries.length > 0) {
    lines.push("Brain entries:");
    for (const e of detail.entries) {
      const path = e.applied ? `  ${e.applied.path}` : "";
      lines.push(`  ${e.id}  ${e.kind}  ${e.layer}  ${e.status}  ${e.title}${path}`);
    }
  }
  if (detail.failureClasses) {
    const parts = Object.entries(detail.failureClasses)
      .filter(([, n]) => (n ?? 0) > 0)
      // Class none (an overlap at a sync, milestone 7) is no one's mistake.
      .map(([c, n]) => `${c === "none" ? "no fault" : c} ${n}`);
    lines.push(`Failure records: ${parts.length > 0 ? parts.join(", ") : "none"}`);
  }
  if (cost) {
    const machines = Object.entries(cost.byMachine)
      .filter(([, value]) => value > 0)
      .map(([machine, value]) => `${machine} ${usd(value)}`);
    lines.push(
      `Spent: ${usd(cost.totalUsd)} of ${usd(task.budgetUsd)}${machines.length > 0 ? ` (${machines.join(", ")})` : ""}`,
    );
  } else {
    lines.push(`Spent: ${usd(0)} of ${usd(task.budgetUsd)}`);
  }
  if (detail.denied.length === 0) {
    lines.push("Denied tool calls: none");
  } else {
    lines.push("Denied tool calls:");
    const bySteps = new Map<string, DeniedGroup[]>();
    for (const group of detail.denied) {
      const list = bySteps.get(group.step) ?? [];
      list.push(group);
      bySteps.set(group.step, list);
    }
    for (const [step, groups] of bySteps) {
      const items = groups.map((g) => `${g.tool} x${g.count} (${g.ruleId})`);
      lines.push(`  ${step}: ${items.join(", ")}`);
    }
  }
  if (detail.leases && detail.leases.length > 0) {
    const now = new Date();
    lines.push(`Runs (last ${detail.leases.length}):`);
    for (const l of detail.leases) {
      const owner = l.ownerKind === "runner" ? "runner" : "terminal";
      const pid = l.pid !== undefined ? ` pid ${l.pid}` : "";
      const end = l.releasedAt
        ? `${l.outcome ?? "ended"} at ${shortTime(l.releasedAt, now)}${l.outcomeNote ? ` (${l.outcomeNote})` : ""}`
        : "running";
      lines.push(
        `  ${shortTime(l.claimedAt, now)}  ${owner}${pid}, from ${l.stateAtClaim}: ${end}`,
      );
    }
  }
  if (detail.abandonCount !== undefined && detail.abandonCount > 0) {
    lines.push(`Runs that stopped unexpectedly in a row: ${detail.abandonCount}`);
  }
  const last = run?.lastFailure;
  if (last) {
    lines.push(
      `Last failure: ${last.step} (${last.machine}), cause ${last.cause}, ${last.count} time${last.count === 1 ? "" : "s"}, ${usd(last.costUsd)} spent on it`,
    );
  }
  lines.push(...hints);
  return lines.join("\n");
}

/** One review: reviewer, status, and finding counts by severity, for example `security: completed, 1 critical`. */
export function renderReviewLine(review: Review): string {
  const status =
    review.status === "carried_forward" && review.carriedFromRound !== undefined
      ? `carried forward from round ${review.carriedFromRound}`
      : review.status.replace("_", " ");
  const reason =
    review.status === "skipped" && review.statusReason ? ` (${review.statusReason})` : "";
  const counts = SeveritySchema.options
    .map(
      (severity) =>
        [severity, review.findings.filter((f) => f.severity === severity).length] as const,
    )
    .filter(([, n]) => n > 0)
    .map(([severity, n]) => `${n} ${severity}`);
  const findings = counts.length > 0 ? counts.join(", ") : "no findings";
  return `${review.reviewer}: ${status}${reason}, ${findings}`;
}

/**
 * Merges refused tool calls from the step metas and the `hook_denied` events without counting a
 * call twice: per step, tool, and rule the larger count wins (metas keep at most 20 per attempt;
 * events also carry denials, such as the tripwire, that no meta lists).
 */
export function mergeDenied(
  metas: Pick<StepMeta, "step" | "denied">[],
  events: Pick<RunEvent, "type" | "step" | "data">[],
): DeniedGroup[] {
  const count = (pairs: { step: string; tool: string; ruleId: string }[]) => {
    const map = new Map<string, number>();
    for (const p of pairs) {
      const key = JSON.stringify([p.step, p.tool, p.ruleId]);
      map.set(key, (map.get(key) ?? 0) + 1);
    }
    return map;
  };
  const fromMetas = count(
    metas.flatMap((m) => (m.denied ?? []).map((d) => ({ step: m.step, ...d }))),
  );
  const fromEvents = count(
    events
      .filter((e) => e.type === "hook_denied")
      .map((e) => ({
        step: e.step ?? "unknown",
        tool: typeof e.data?.tool === "string" ? e.data.tool : "(none)",
        ruleId: typeof e.data?.ruleId === "string" ? e.data.ruleId : "unknown",
      })),
  );
  const groups: DeniedGroup[] = [];
  for (const key of new Set([...fromMetas.keys(), ...fromEvents.keys()])) {
    const [step, tool, ruleId] = JSON.parse(key) as [string, string, string];
    groups.push({
      step,
      tool,
      ruleId,
      count: Math.max(fromMetas.get(key) ?? 0, fromEvents.get(key) ?? 0),
    });
  }
  return groups;
}
