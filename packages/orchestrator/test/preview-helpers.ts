import { join } from "node:path";
import {
  type NewPreview,
  type PreviewFailureReason,
  type PreviewHandle,
  type PreviewHost,
  PreviewSchema,
  type PreviewStartInput,
  type PreviewStartResult,
  type PreviewStatus,
  type Project,
  type ProjectHost,
  pickPort,
  previewLabel,
  previewSettings,
  type Workspace,
} from "@apptoria/core";
import type { Harness } from "./helpers.js";
import { git, writeIn } from "./helpers.js";

/** A scripted start failure of `FakePreviewHost`. */
export type FakeStartFailure = {
  reason: PreviewFailureReason;
  detail?: string;
  prepared?: boolean;
};

type Served = { handle: PreviewHandle; exit: (code: number | null) => void; stopped: boolean };

/**
 * A `PreviewHost` for supervisor tests (milestone 6 design 15): records every call, answers
 * `start` from a script (success by default, on the first port of the range that is not taken),
 * and hands out handles whose exit the test controls. With a project host, `prepare` and
 * `remove` make real snapshots, so the source checks see real files.
 */
export class FakePreviewHost implements PreviewHost {
  readonly kind = "local";
  readonly prepares: string[] = [];
  readonly starts: { previewId: string; input: PreviewStartInput }[] = [];
  readonly stops: number[] = [];
  readonly leftovers: number[] = [];
  readonly removes: string[] = [];
  /** Answers of the next `start` calls; an empty script means success. */
  readonly startScript: (FakeStartFailure | "ok")[] = [];
  /** Answers of the next `remove` calls; an empty script means true. */
  readonly removeScript: boolean[] = [];
  /** While set, `start` waits for it (one start at a time). */
  gate: Promise<void> | undefined;
  private readonly served = new Map<number, Served>();
  private nextPid = 7000;

  constructor(
    private readonly projectHost?: Pick<ProjectHost, "ensureSnapshot" | "removeSnapshot">,
  ) {}

  async prepare(input: {
    project: Project;
    taskId: string;
    previewId: string;
    commitSha: string;
    baseSha: string;
  }): ReturnType<PreviewHost["prepare"]> {
    this.prepares.push(input.previewId);
    if (!this.projectHost) {
      const workspace: Workspace = {
        path: join(input.project.location, ".no-snapshot"),
        branch: "",
        baseRef: input.baseSha,
        baseSha: input.baseSha,
      };
      return { ok: true, workspace };
    }
    try {
      const workspace = await this.projectHost.ensureSnapshot(input.project, {
        name: `${input.taskId}-${input.previewId}`,
        sha: input.commitSha,
        baseSha: input.baseSha,
      });
      return { ok: true, workspace };
    } catch (error) {
      return { ok: false, reason: "commit_missing", detail: (error as Error).message };
    }
  }

  async start(input: PreviewStartInput): Promise<PreviewStartResult> {
    const previewId = input.env.APP_PREVIEW_ID ?? "";
    this.starts.push({ previewId, input });
    if (this.gate) await this.gate;
    const next = this.startScript.shift() ?? "ok";
    if (next !== "ok") {
      return {
        ok: false,
        reason: next.reason,
        detail: next.detail ?? `scripted ${next.reason}`,
        prepared: next.prepared ?? input.prepared,
      };
    }
    const port = pickPort(input.portRange, input.takenPorts, input.preferredPort) ?? 0;
    const pid = this.nextPid++;
    let exit: (code: number | null) => void = () => {};
    const exited = new Promise<{ code: number | null }>((resolve) => {
      exit = (code) => resolve({ code });
    });
    const handle: PreviewHandle = {
      pid,
      port,
      url: `http://localhost:${port}${input.startPath ?? ""}`,
      exited,
    };
    this.served.set(pid, { handle, exit, stopped: false });
    return { ok: true, handle, prepared: true, loopback: "passed" };
  }

  async stop(handle: PreviewHandle): Promise<void> {
    this.stops.push(handle.pid);
    const served = this.served.get(handle.pid);
    if (served) {
      served.stopped = true;
      served.exit(null);
    }
  }

  async stopLeftover(input: { pid: number; startedAt: string }): Promise<void> {
    this.leftovers.push(input.pid);
  }

  async remove(input: { project: Project; taskId: string; previewId: string }): Promise<boolean> {
    this.removes.push(input.previewId);
    const answer = this.removeScript.shift() ?? true;
    if (!answer) return false;
    if (this.projectHost) {
      return this.projectHost.removeSnapshot(input.project, `${input.taskId}-${input.previewId}`);
    }
    return true;
  }

  /** Makes a served app exit as if it crashed. */
  exit(pid: number, code: number | null): void {
    this.served.get(pid)?.exit(code);
  }

  /** The pids of apps that run (started and not stopped). */
  running(): number[] {
    return [...this.served.entries()].filter(([, s]) => !s.stopped).map(([pid]) => pid);
  }
}

export const PREVIEW_PACKAGE_JSON = `${JSON.stringify(
  {
    name: "preview-product",
    private: true,
    type: "commonjs",
    scripts: {
      lint: "node scripts/lint.mjs",
      test: "node --test",
      preview: "node server.js",
      "seed:preview": "node seed.js",
    },
  },
  null,
  2,
)}\n`;

/** Commits files on a new branch of the product repo from `from`, and returns the commit. */
export function commitOnBranch(
  repo: string,
  branch: string,
  files: Record<string, string>,
  from = "main",
): string {
  git(repo, "checkout", "-q", "-b", branch, from);
  for (const [rel, text] of Object.entries(files)) writeIn(repo, rel, text);
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", `feat: ${branch}`);
  const sha = git(repo, "rev-parse", "HEAD");
  git(repo, "checkout", "-q", "main");
  return sha;
}

/**
 * Creates a preview row with its `preview.json` and a note, as `publishPreview` leaves them,
 * without running a task. Returns the row.
 */
export async function seedPreview(
  h: Harness,
  input: {
    taskId: string;
    unitId?: string;
    sha: string;
    baseSha: string;
    at: Date;
    status?: PreviewStatus;
    desired?: NewPreview["desired"];
  },
) {
  if (!h.previews) throw new Error("the harness has no preview store");
  const settings = previewSettings();
  const row = await h.previews.create({
    tenantId: h.env.tenantId,
    taskId: input.taskId,
    projectId: h.project.projectId,
    unitId: input.unitId ?? "I1",
    incrementId: input.unitId?.startsWith("I") ? input.unitId : "I1",
    commitSha: input.sha,
    baseSha: input.baseSha,
    trigger: "per_milestone",
    requestedBy: "factory",
    requestedAt: input.at.toISOString(),
    expiresAt: new Date(input.at.getTime() + settings.maxAgeDays * 86_400_000).toISOString(),
    status: input.status ?? "requested",
    desired: input.desired ?? "running",
  });
  const ref = { tenantId: h.env.tenantId, taskId: input.taskId };
  const preview = PreviewSchema.parse({
    schemaVersion: 1,
    taskId: input.taskId,
    tenantId: h.env.tenantId,
    projectId: h.project.projectId,
    id: row.previewId,
    unitId: row.unitId,
    incrementId: row.incrementId,
    incrementTitle: `Increment ${row.incrementId.slice(1)}`,
    commitSha: row.commitSha,
    baseSha: row.baseSha,
    trigger: row.trigger,
    host: "local",
    status: row.status,
    desired: row.desired,
    label: previewLabel({
      taskId: input.taskId,
      previewId: row.previewId,
      date: "2026-12-07",
      language: "en",
    }),
    sampleData: "seed_script",
    note: { source: "model" },
    checks: [],
    requestedBy: row.requestedBy,
    requestedAt: row.requestedAt,
    expiresAt: row.expiresAt,
  });
  await h.runLog.writeJson(ref, `previews/${row.previewId}/preview.json`, preview, "internal");
  await h.runLog.writeText(
    ref,
    `previews/${row.previewId}/what-to-test.md`,
    "# What to test: Increment 1\n\n## Try this\n1. **Try the new part**: Open the app.\n2. **Check the list**: Look at it.\n",
    "client",
  );
  return row;
}
