import {
  type PreviewFeedbackEntry,
  PreviewFeedbackFileSchema,
  type PreviewRow,
  PreviewSchema,
  plannedPreviewsText,
  type RunLog,
  RunStateSchema,
  SpecSchema,
  type TaskRecord,
  type TaskRef,
} from "@apptoria/core";

/**
 * How `apptoria preview`, `status`, `review`, `approve`, and `runner` show previews (milestone 6
 * design 11). Read-only: nothing here starts, stops, or opens anything.
 */

/** One feedback entry that the analysis has not taken yet. */
export type WaitingFeedback = { ref: string; previewId: string; entry: PreviewFeedbackEntry };

const previewNumber = (id: string) => Number(id.replace(/^\D+/, ""));

/**
 * The feedback of a task (design 9.2), read outside the task lock: every entry of
 * `previews/P*\/feedback.json` that `run.json` `consumedFeedback` does not list, oldest first,
 * and the references already used.
 */
export async function feedbackState(
  runLog: Pick<RunLog, "list" | "readJson">,
  ref: TaskRef,
): Promise<{ waiting: WaitingFeedback[]; used: string[] }> {
  const run = RunStateSchema.safeParse(
    await runLog.readJson(ref, "run.json").catch(() => undefined),
  );
  const used = run.success ? (run.data.consumedFeedback ?? []) : [];
  const consumed = new Set(used);
  const files = (await runLog.list(ref, "previews/").catch(() => [] as string[])).filter((p) =>
    /^previews\/P\d+\/feedback\.json$/.test(p),
  );
  const waiting: WaitingFeedback[] = [];
  for (const path of files) {
    const previewId = path.split("/")[1] as string;
    const file = PreviewFeedbackFileSchema.safeParse(
      await runLog.readJson(ref, path).catch(() => undefined),
    );
    for (const entry of file.success ? file.data.entries : []) {
      const key = `${previewId}/${entry.id}`;
      if (!consumed.has(key)) waiting.push({ ref: key, previewId, entry });
    }
  }
  waiting.sort(
    (a, b) =>
      a.entry.at.localeCompare(b.entry.at) ||
      previewNumber(a.previewId) - previewNumber(b.previewId) ||
      previewNumber(a.entry.id) - previewNumber(b.entry.id),
  );
  return { waiting, used };
}

/** `Feedback: 1 waiting (P2/F1), 0 used`. */
export function feedbackLine(state: { waiting: WaitingFeedback[]; used: string[] }): string {
  const refs = state.waiting.map((w) => w.ref);
  const list = refs.length > 0 ? ` (${refs.join(", ")})` : "";
  return `Feedback: ${refs.length} waiting${list}, ${state.used.length} used`;
}

/** `Feedback P3/F1 was not used.` or `Feedback P3/F1, P3/F2 were not used.` */
export function notUsedLine(waiting: WaitingFeedback[]): string {
  const refs = waiting.map((w) => w.ref);
  return `Feedback ${refs.join(", ")} ${refs.length === 1 ? "was" : "were"} not used.`;
}

/** The text of a preview's mode: `per_milestone`, or `every_n_tasks, n 3`. */
export function previewModeText(record: TaskRecord): string {
  const config = record.task.previews;
  return config.mode === "every_n_tasks" ? `every_n_tasks, n ${config.n}` : config.mode;
}

/**
 * Milestone 8 item 35: how many previews the plan implies in mode `auto`, for example
 * `previews: after part 2 and at the end`. Undefined for other modes or without a plan. A
 * criterion checked by screenshot means UI; otherwise the changed files decide later.
 */
export async function plannedPreviewsLine(
  runLog: Pick<RunLog, "readJson">,
  ref: TaskRef,
  record: TaskRecord,
): Promise<string | undefined> {
  if (record.task.previews.mode !== "auto") return undefined;
  const spec = SpecSchema.safeParse(
    await runLog.readJson(ref, "01-spec/spec.json").catch(() => undefined),
  );
  if (!spec.success) return undefined;
  const screenshots = spec.data.acceptanceCriteria.some((c) => c.checkedBy === "screenshot");
  const text = plannedPreviewsText(
    record.task.previews,
    spec.data.increments.length,
    screenshots ? true : undefined,
  );
  return text === undefined ? undefined : `previews: ${text}`;
}

/** Whether the row is served now: running under the live runner. */
export function isServed(row: PreviewRow, liveRunnerId: string | undefined): boolean {
  return row.status === "running" && liveRunnerId !== undefined && row.runnerId === liveRunnerId;
}

/**
 * The status as the Operator should read it (design 6.1): a row that says `running` or
 * `starting` under a runner that is no longer live is stopped for the factory.
 */
export function effectiveStatus(
  row: PreviewRow,
  liveRunnerId: string | undefined,
): { kind: string; text: string } {
  const firstLine = (row.detail ?? "").split(/\r?\n/)[0]?.trim() ?? "";
  switch (row.status) {
    case "running":
    case "starting":
      if (liveRunnerId !== undefined && row.runnerId === liveRunnerId) {
        return { kind: row.status, text: row.status };
      }
      return { kind: "stopped", text: "stopped (runner not running)" };
    case "requested":
      return liveRunnerId === undefined
        ? { kind: "requested", text: "waiting for the runner" }
        : { kind: "requested", text: "requested" };
    case "stopped":
      return { kind: "stopped", text: `stopped (${row.reason ?? "operator"})` };
    case "failed":
      return {
        kind: "failed",
        text: `failed (${row.reason ?? "internal_error"})${firstLine ? `: ${firstLine}` : ""}`,
      };
    case "removed":
      return { kind: "removed", text: `removed (${row.reason ?? "expired"})` };
    default:
      return { kind: row.status, text: row.status };
  }
}

const pad2 = (n: number) => String(n).padStart(2, "0");

/** Local `YYYY-MM-DD HH:MM`. */
export function localDateTime(iso: string): string {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** The increment title of a preview, from its `preview.json`; empty when it cannot be read. */
export async function incrementTitle(
  runLog: Pick<RunLog, "readJson">,
  row: PreviewRow,
): Promise<string> {
  const parsed = PreviewSchema.safeParse(
    await runLog
      .readJson(
        { tenantId: row.tenantId, taskId: row.taskId },
        `previews/${row.previewId}/preview.json`,
      )
      .catch(() => undefined),
  );
  return parsed.success ? parsed.data.incrementTitle : "";
}

/**
 * One preview line (design 11.1):
 * `P2  I2  running  http://localhost:4301  a1b2c3d  2026-12-08 10:14  Create orders`, with the
 * restart command for a stopped one.
 */
export function previewLine(
  row: PreviewRow,
  input: { liveRunnerId: string | undefined; title: string; prefix: string },
): string {
  const status = effectiveStatus(row, input.liveRunnerId);
  const parts = [row.previewId, row.incrementId, status.text];
  if (isServed(row, input.liveRunnerId) && row.url) parts.push(row.url);
  parts.push(row.commitSha.slice(0, 7), localDateTime(row.requestedAt));
  if (input.title) parts.push(input.title);
  const restart =
    status.kind === "stopped" && row.desired !== "removed"
      ? `  restart: ${input.prefix} preview ${row.taskId} --open ${row.previewId}`
      : "";
  return `${parts.join("  ")}${restart}`;
}

/** `2 running, 1 stopped` by effective status, in a fixed order. */
export function countsText(rows: PreviewRow[], liveRunnerId: string | undefined): string {
  const order = ["running", "starting", "requested", "preparing", "stopped", "failed"];
  const counts = new Map<string, number>();
  for (const row of rows) {
    const kind = effectiveStatus(row, liveRunnerId).kind;
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  const parts = order.filter((k) => counts.has(k)).map((k) => `${counts.get(k)} ${k}`);
  return parts.length > 0 ? parts.join(", ") : "none";
}

/** Rows of a task in preview order. */
export function byPreviewNumber(rows: PreviewRow[]): PreviewRow[] {
  return [...rows].sort(
    (a, b) =>
      a.taskId.localeCompare(b.taskId) || previewNumber(a.previewId) - previewNumber(b.previewId),
  );
}

/** The status texts of a task's previews for `apptoria status T-NNNN` (design 11.2). */
export function previewStatusLines(rows: PreviewRow[], liveRunnerId: string | undefined): string[] {
  return byPreviewNumber(rows).map((row) => {
    const status = effectiveStatus(row, liveRunnerId);
    const url = isServed(row, liveRunnerId) && row.url ? `  ${row.url}` : "";
    return `  ${row.previewId}  ${row.incrementId}  ${status.text}${url}`;
  });
}
