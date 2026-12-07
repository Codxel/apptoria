import {
  findLeaksIn,
  type IntakeChannel,
  type IntakeCursors,
  type IntakeItem,
  IntakeItemSchema,
  type IntakeUpdate,
  intakeUpdate,
  type TaskKind,
} from "@apptoria/core";
import type { Resolved } from "../context.js";
import { createTaskImpl } from "../handlers/intake.js";
import { every, type HousekeepingJob } from "../runner/housekeeping.js";

/** An item `intakeItem` will not turn into a task: invalid, or for a product that is not registered. */
export class IntakeRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IntakeRefusedError";
  }
}

export type IntakeResult = { status: "created" | "existing"; taskId: string };

/** Items a channel is asked for per poll (design 10). */
export const INTAKE_POLL_LIMIT = 20;
/** How often the runner polls the channels. */
export const INTAKE_POLL_MS = 60_000;

/**
 * Sends one acknowledgement to the item's origin (design 10), when the channel takes them. The
 * message is built by code from a fixed table and must pass the leak filter with the config's
 * model and provider names as extra terms: an issue may be visible to a Client. Returns false,
 * and sends nothing, when the filter stops it or the channel takes none.
 */
export async function acknowledgeIntake(
  d: Pick<Resolved, "internalTerms">,
  channel: IntakeChannel | undefined,
  item: Pick<IntakeItem, "source" | "externalId" | "projectId">,
  update: IntakeUpdate,
): Promise<boolean> {
  if (!channel?.acknowledge) return false;
  if (findLeaksIn(update.message, { extraTerms: d.internalTerms }).length > 0) return false;
  await channel.acknowledge(
    { source: item.source, externalId: item.externalId, projectId: item.projectId },
    update,
  );
  return true;
}

/**
 * One external request (design 10): parses the item, returns the task already made for it,
 * refuses an unknown product (never creates one), creates the task with the item's source,
 * external id, and requester, links it, hands it to the runner, and acknowledges it when
 * `channel` is given. A `sentry` item is a bugfix unless it says otherwise. The item gets no
 * more rights than a task typed by the Operator.
 */
export async function intakeItem(
  d: Resolved,
  raw: IntakeItem,
  channel?: IntakeChannel,
): Promise<IntakeResult> {
  const parsed = IntakeItemSchema.safeParse(raw);
  if (!parsed.success) {
    throw new IntakeRefusedError(`Invalid intake item: ${parsed.error.issues[0]?.message ?? ""}`);
  }
  const item = parsed.data;
  const ledger = d.intakeLedger;
  if (!ledger) throw new Error("Intake needs an intake ledger, which is not configured");
  const tenantId = d.env.tenantId;
  const known = await ledger.find(tenantId, item.source, item.externalId);
  if (known !== undefined) return { status: "existing", taskId: known };
  const project = await d.projects.get({ tenantId, projectId: item.projectId });
  if (!project) {
    throw new IntakeRefusedError(
      `Project ${item.projectId} is not registered; an intake item never creates a product`,
    );
  }
  if (item.kind === "brain") {
    throw new IntakeRefusedError("Tasks of kind brain are not supported from intake");
  }
  const kind: TaskKind | undefined = item.kind ?? (item.source === "sentry" ? "bugfix" : undefined);
  const title = item.title?.trim();
  const record = await createTaskImpl(d, {
    text: title ? `${title}\n\n${item.text}` : item.text,
    project,
    requestedBy: item.requestedBy,
    source: item.source,
    external: { id: item.externalId, ...(item.url !== undefined ? { url: item.url } : {}) },
    ...(kind !== undefined ? { kind } : {}),
    ...(item.language !== undefined ? { language: item.language } : {}),
    ...(item.priority !== undefined ? { priority: item.priority } : {}),
  });
  const taskId = record.task.id;
  await ledger.link(tenantId, item.source, item.externalId, taskId, item.receivedAt);
  await d.queue?.enqueue?.(tenantId, taskId);
  await acknowledgeIntake(d, channel, item, intakeUpdate("accepted", taskId, record.task.language));
  return { status: "created", taskId };
}

export type PollSummary = {
  created: string[];
  existing: string[];
  refused: { source: string; externalId: string; reason: string }[];
};

/**
 * Polls each channel once (design 10), at most `INTAKE_POLL_LIMIT` items, and passes each to
 * `intakeItem`. A refused item is reported and skipped; the cursor moves on after the batch.
 */
export async function pollIntake(
  d: Resolved,
  channels: readonly IntakeChannel[],
  cursors: IntakeCursors,
): Promise<PollSummary> {
  const summary: PollSummary = { created: [], existing: [], refused: [] };
  const tenantId = d.env.tenantId;
  for (const channel of channels) {
    const cursor = await cursors.cursor(tenantId, channel.source);
    const batch = await channel.poll({
      tenantId,
      ...(cursor !== undefined ? { cursor } : {}),
      limit: INTAKE_POLL_LIMIT,
    });
    for (const item of batch.items.slice(0, INTAKE_POLL_LIMIT)) {
      try {
        const result = await intakeItem(d, item, channel);
        summary[result.status].push(result.taskId);
      } catch (error) {
        if (!(error instanceof IntakeRefusedError)) throw error;
        summary.refused.push({
          source: String(item.source),
          externalId: String(item.externalId),
          reason: error.message,
        });
      }
    }
    if (batch.cursor !== undefined && batch.cursor !== cursor) {
      await cursors.setCursor(tenantId, channel.source, batch.cursor);
    }
  }
  return summary;
}

/** The runner's housekeeping job that polls the channels once a minute (design 10). */
export function intakePollJob(poll: () => Promise<PollSummary>): HousekeepingJob {
  return {
    name: "intake",
    isDue: every(INTAKE_POLL_MS),
    run: async () => {
      const s = await poll();
      const parts: string[] = [];
      if (s.created.length > 0) parts.push(`created ${s.created.join(", ")}`);
      if (s.refused.length > 0) {
        parts.push(
          `refused ${s.refused.map((r) => `${r.source} ${r.externalId} (${r.reason})`).join("; ")}`,
        );
      }
      return parts.length > 0 ? parts.join("; ") : undefined;
    },
  };
}
