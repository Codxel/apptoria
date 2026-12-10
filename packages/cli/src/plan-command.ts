import { AnalysisSchema, RunStateSchema, SpecSchema, type TaskRecord } from "@apptoria/core";
import {
  planApprovalReasons,
  planReasons,
  RUN_PATHS,
  RUN_STATE_PATH,
} from "@apptoria/orchestrator";
import type { Composed } from "./compose.js";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { plannedPreviewsLine } from "./preview-view.js";
import {
  continueAndReport,
  FOREGROUND_OPTION,
  parse,
  readUserFile,
  requireTaskId,
  setup,
  UsageError,
} from "./task-command.js";

const USAGE =
  'apptoria plan T-NNNN --show | --approve | --refine "<comments>" | --refine-file <path> [--foreground]';

/** Why the current plan needs approval, computed as the orchestrator does. Undefined if unknown. */
async function approvalReasons(
  app: Composed,
  record: TaskRecord,
  operator: string,
): Promise<string[] | undefined> {
  const ref = { tenantId: record.task.tenantId, taskId: record.task.id };
  const run = RunStateSchema.safeParse(await app.runLog.readJson(ref, RUN_STATE_PATH));
  if (!run.success) return undefined;
  const analysis = AnalysisSchema.safeParse(
    await app.runLog.readJson(ref, RUN_PATHS.analysis(run.data.round)),
  );
  const spec = SpecSchema.safeParse(await app.runLog.readJson(ref, RUN_PATHS.spec));
  if (!analysis.success || !spec.success) return undefined;
  if (!run.data.feedbackResume) {
    return planApprovalReasons(record.task, analysis.data, spec.data, operator);
  }
  // A plan updated after preview feedback: the same reasons the plan step used (design 10.4).
  const ctx = { task: record.task, ref, d: { runLog: app.runLog, env: { operator } } };
  return planReasons(
    ctx as unknown as Parameters<typeof planReasons>[0],
    run.data,
    analysis.data,
    spec.data,
  );
}

/**
 * `apptoria plan T-NNNN --show` prints the plan and why it needs approval; `--approve`,
 * `--refine "<comments>"`, or `--refine-file <path>` decide it as the Operator and continue the
 * run without prompting (design 8.7). Cancel stays `apptoria cancel`.
 */
export async function planCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    show: { type: "boolean" },
    approve: { type: "boolean" },
    refine: { type: "string" },
    "refine-file": { type: "string" },
    ...FOREGROUND_OPTION,
  });
  const id = requireTaskId(positionals, USAGE);
  const actions = (["show", "approve", "refine", "refine-file"] as const).filter(
    (k) => values[k] !== undefined && values[k] !== false,
  );
  if (actions.length !== 1) throw new UsageError(`Give exactly one action: ${USAGE}`);
  const action = actions[0];
  let comments: string | undefined;
  if (action === "refine") comments = String(values.refine).trim();
  if (action === "refine-file")
    comments = (await readUserFile(String(values["refine-file"]))).trim();
  if (comments !== undefined && !comments) {
    throw new UsageError("Keep refining needs comments (the text or the file is empty)");
  }

  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    const prefix = commandPrefix(io.env);
    if (action === "show") {
      const md = await app.runLog.readText(
        { tenantId: env.tenantId, taskId: id },
        RUN_PATHS.planInternal,
      );
      if (md === undefined) throw new UsageError(`${id} has no plan yet (state ${record.state})`);
      io.out(md.trimEnd());
      io.out("");
      const reasons = await approvalReasons(app, record, env.operator);
      if (reasons === undefined) io.out("Approval reasons: unknown (analysis or spec missing)");
      else if (reasons.length === 0) io.out("Approval reasons: none (approved automatically)");
      else io.out(`Approval reasons: ${reasons.join(", ")}`);
      const planned = await plannedPreviewsLine(
        app.runLog,
        { tenantId: env.tenantId, taskId: id },
        record,
      );
      if (planned) io.out(planned);
      if (record.state === "plan_review") {
        io.out(`Approve: ${prefix} plan ${id} --approve`);
        io.out(
          `Keep refining: ${prefix} plan ${id} --refine "<comments>"  (or --refine-file <path>)`,
        );
        io.out(`Cancel: ${prefix} cancel ${id}`);
      } else {
        io.out(`${id} is ${record.state}, not waiting for a plan decision.`);
      }
      return 0;
    }
    if (record.state !== "plan_review") {
      throw new UsageError(`${id} is not in plan review (state ${record.state})`);
    }
    try {
      await app.orchestrator.decidePlan(env.tenantId, id, {
        decision: action === "approve" ? "approved" : "refine",
        ...(comments !== undefined ? { comments } : {}),
        decidedBy: env.operator,
        role: "operator",
      });
    } catch (error) {
      throw new UsageError((error as Error).message);
    }
    io.out(
      action === "approve"
        ? `Plan approved for ${id}.`
        : `Sent ${id} back to analysis with your comments.`,
    );
    return await continueAndReport(app, io, env.tenantId, id, {
      foreground: Boolean(values.foreground),
    });
  } finally {
    await app.close();
  }
}
