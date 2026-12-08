import {
  type CiReport,
  CiReportSchema,
  type PreviewRequest,
  PreviewRequestSchema,
  type PreviewRow,
  type TaskState,
  TERMINAL_STATES,
} from "@apptoria/core";
import type { Ctx, Resolved } from "../context.js";
import { TaskLockedError, withTaskLock } from "../driver.js";
import { readSpec } from "../handlers/load.js";
import { paths } from "../handlers/paths.js";
import type { BuildUnit } from "../handlers/unit.js";
import { fixUnitId } from "../handlers/unit.js";
import { previewsEnabled, publishPreview } from "./publish.js";

/** What `requestPreview` did (milestone 6 design 11.1, `apptoria preview --now`). */
export type PreviewRequestResult =
  | { status: "recorded"; preview: PreviewRow; unitId: string; incrementId: string; sha: string }
  | {
      status: "requested";
      /** `running`: a worker holds the task; `no_verified`: no unit was verified yet. */
      reason: "running" | "no_verified";
      state: TaskState;
    }
  | { status: "refused"; reason: "finished" | "previews_off"; state: TaskState };

/** Lexicographic order of two number keys. */
function compareKeys(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * The newest verified unit of the task (design 11.1): increments in spec order, then fix rounds
 * by round, then attempts. Its `headSha` is the commit a preview is pinned at.
 */
export async function latestVerified(
  ctx: Ctx,
): Promise<{ unit: BuildUnit; report: CiReport } | undefined> {
  const paths03 = (await ctx.d.runLog.list(ctx.ref, "03-verify/")).filter((p) =>
    /^03-verify\/[^/]+\/ci-report\.json$/.test(p),
  );
  if (paths03.length === 0) return undefined;
  const spec = await readSpec(ctx).catch(() => undefined);
  if (!spec) return undefined;
  let best: { key: number[]; unit: BuildUnit; report: CiReport } | undefined;
  for (const path of paths03) {
    const parsed = CiReportSchema.safeParse(await ctx.d.runLog.readJson(ctx.ref, path));
    if (!parsed.success || !parsed.data.passed) continue;
    const report = parsed.data;
    const fix = /^R(\d+)$/.exec(report.incrementId);
    let unit: BuildUnit;
    let key: number[];
    if (fix) {
      const round = Number(fix[1]);
      unit = { kind: "fix", id: fixUnitId(round), round };
      key = [1, round, report.attempt];
    } else {
      const index = spec.increments.findIndex((i) => i.id === report.incrementId);
      const increment = spec.increments[index];
      if (!increment) continue;
      unit = { kind: "increment", id: increment.id, index, increment };
      key = [0, index, report.attempt];
    }
    if (!best || compareKeys(key, best.key) > 0) best = { key, unit, report };
  }
  return best ? { unit: best.unit, report: best.report } : undefined;
}

/**
 * `apptoria preview T-NNNN --now` (design 5.1 rule 2 and 11.1), in every mode: records the
 * request, and when no worker holds the task and a unit was verified, records the preview at once
 * under the task lock for the newest verified commit. Otherwise the request waits for the next
 * verified unit.
 */
export async function requestPreviewImpl(
  d: Resolved,
  ref: { tenantId: string; taskId: string },
  by: string,
): Promise<PreviewRequestResult> {
  const record = await d.store.get(ref.tenantId, ref.taskId);
  if (!record) throw new Error(`Task ${ref.taskId} not found`);
  if (TERMINAL_STATES.has(record.state)) {
    return { status: "refused", reason: "finished", state: record.state };
  }
  if (!previewsEnabled({ d })) {
    return { status: "refused", reason: "previews_off", state: record.state };
  }
  const request: PreviewRequest = PreviewRequestSchema.parse({
    schemaVersion: 1,
    taskId: ref.taskId,
    requestedBy: by,
    requestedAt: d.now().toISOString(),
  });
  await d.runLog.writeJson(ref, paths.previewRequest, request, "internal");
  try {
    return await withTaskLock(d, ref, async (ctx, locked) => {
      if (TERMINAL_STATES.has(locked.state)) {
        return { status: "refused", reason: "finished", state: locked.state } as const;
      }
      const latest = await latestVerified(ctx);
      if (!latest)
        return { status: "requested", reason: "no_verified", state: locked.state } as const;
      const preview = await publishPreview(ctx, {
        unit: latest.unit,
        sha: latest.report.headSha,
        trigger: "on_demand",
        requestedBy: by,
      });
      return {
        status: "recorded",
        preview,
        unitId: latest.unit.id,
        incrementId: preview.incrementId,
        sha: latest.report.headSha,
      } as const;
    });
  } catch (error) {
    if (!(error instanceof TaskLockedError)) throw error;
    return { status: "requested", reason: "running", state: record.state };
  }
}
