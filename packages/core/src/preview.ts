import { z } from "zod";
import type { Language } from "./analysis.js";
import type { FactoryConfig } from "./config.js";
import { findLeaks, type LeakOptions } from "./leak-filter.js";
import type { ProjectVerifyConfig } from "./project.js";
import { SECRET_PATTERNS } from "./secret-patterns.js";
import type { Spec } from "./spec.js";
import type { PreviewConfig, PreviewDefaultMode } from "./task.js";

/**
 * Local previews (milestone 6). Schemas of the preview record, the feedback and request files,
 * and the pure rules: when a preview is due, which commands start it, the source checks, the
 * banner variables, the port choice, and the "what to test" note written by code.
 */

export const PREVIEW_ID_PATTERN = /^P\d+$/;
export const PREVIEW_STATUSES = [
  "preparing",
  "requested",
  "starting",
  "running",
  "stopped",
  "failed",
  "removed",
] as const;
export const PREVIEW_DESIRED = ["running", "stopped", "removed"] as const;
export const PREVIEW_TRIGGERS = [
  "per_milestone",
  "every_n_tasks",
  "daily",
  "on_demand",
  "auto",
] as const;
export const PREVIEW_STOP_REASONS = ["operator", "evicted", "runner_stopped", "exited"] as const;
export const PREVIEW_REMOVE_REASONS = ["merged", "cancelled", "expired"] as const;
export const PREVIEW_FAILURE_REASONS = [
  "commit_missing",
  "worktree_failed",
  "secret_in_source",
  "no_start_command",
  "install_failed",
  "seed_failed",
  "no_free_port",
  "port_busy",
  "start_failed",
  "not_ready",
  "not_loopback",
  "internal_error",
] as const;

export type PreviewStatus = (typeof PREVIEW_STATUSES)[number];
export type PreviewDesired = (typeof PREVIEW_DESIRED)[number];
export type PreviewTrigger = (typeof PREVIEW_TRIGGERS)[number];
export type PreviewStopReason = (typeof PREVIEW_STOP_REASONS)[number];
export type PreviewRemoveReason = (typeof PREVIEW_REMOVE_REASONS)[number];
export type PreviewFailureReason = (typeof PREVIEW_FAILURE_REASONS)[number];
export type PreviewSampleData = "seed_script" | "documented" | "none";

/** The URL of a local preview: `http://localhost:<port>` and an optional path, nothing else. */
export const PREVIEW_URL_PATTERN = /^http:\/\/localhost:\d+(\/[\w\-./]*)?$/;

export const PreviewCheckSchema = z.strictObject({
  name: z.enum(["secret_files", "secret_values", "scrubbed_env", "loopback"]),
  status: z.enum(["passed", "fixed", "failed", "skipped"]),
  /** File names and counts, never a value. */
  detail: z.string().max(500).optional(),
});
export type PreviewCheck = z.infer<typeof PreviewCheckSchema>;

/** `runs/T-NNNN/previews/Pn/preview.json` (internal): the audit copy of the row (design 3.2). */
export const PreviewSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  tenantId: z.string(),
  projectId: z.string(),
  id: z.string().regex(PREVIEW_ID_PATTERN),
  unitId: z.string(),
  incrementId: z.string().regex(/^I\d+$/),
  incrementTitle: z.string(),
  commitSha: z.string(),
  baseSha: z.string(),
  trigger: z.enum(PREVIEW_TRIGGERS),
  /** `PreviewHost.kind`: "local" in phase 1. */
  host: z.string(),
  status: z.enum(PREVIEW_STATUSES),
  desired: z.enum(PREVIEW_DESIRED),
  reason: z.string().optional(),
  detail: z.string().max(2000).optional(),
  url: z.string().regex(PREVIEW_URL_PATTERN).optional(),
  port: z.number().int().optional(),
  pid: z.number().int().optional(),
  runnerId: z.string().optional(),
  /** The banner text the app shows (design 10.1). */
  label: z.string(),
  sampleData: z.enum(["seed_script", "documented", "none"]),
  note: z.strictObject({
    source: z.enum(["model", "code"]),
    fallbackReason: z.string().optional(),
  }),
  checks: z.array(PreviewCheckSchema),
  /** "factory", or the Operator's name for `--now`. */
  requestedBy: z.string().min(1),
  requestedAt: z.iso.datetime(),
  startedAt: z.iso.datetime().optional(),
  stoppedAt: z.iso.datetime().optional(),
  removedAt: z.iso.datetime().optional(),
  expiresAt: z.iso.datetime(),
});
export type Preview = z.infer<typeof PreviewSchema>;

/** `previews/Pn/feedback.json` (internal), written only by the CLI (design 3.4). */
export const PreviewFeedbackFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  previewId: z.string().regex(PREVIEW_ID_PATTERN),
  entries: z.array(
    z.strictObject({
      /** Per preview; the reference is "P2/F1". */
      id: z.string().regex(/^F\d+$/),
      at: z.iso.datetime(),
      by: z.string().min(1),
      /** Phase 1 writes "operator". */
      role: z.enum(["operator", "client", "user"]),
      text: z.string().min(1).max(4000),
    }),
  ),
});
export type PreviewFeedbackFile = z.infer<typeof PreviewFeedbackFileSchema>;
export type PreviewFeedbackEntry = PreviewFeedbackFile["entries"][number];

/** `previews/request.json`: a waiting on-demand request (`--now`). */
export const PreviewRequestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  requestedBy: z.string().min(1),
  requestedAt: z.iso.datetime(),
});
export type PreviewRequest = z.infer<typeof PreviewRequestSchema>;

/** One row of the `previews` table (design 3.1): the live state the processes share. */
export type PreviewRow = {
  tenantId: string;
  taskId: string;
  previewId: string;
  projectId: string;
  unitId: string;
  incrementId: string;
  commitSha: string;
  baseSha: string;
  trigger: PreviewTrigger;
  status: PreviewStatus;
  desired: PreviewDesired;
  reason?: string;
  detail?: string;
  port?: number;
  url?: string;
  pid?: number;
  runnerId?: string;
  host?: string;
  /** The worktree exists on disk. */
  worktree: boolean;
  /** Install and seed ran in that worktree. */
  prepared: boolean;
  /** The ready or failed notice was sent. */
  notified: boolean;
  failureRecorded: boolean;
  requestedBy: string;
  requestedAt: string;
  startedAt?: string;
  stoppedAt?: string;
  removedAt?: string;
  lastOpenedAt?: string;
  expiresAt: string;
};

/** What `PreviewStore.create` needs. The store allocates the id; status and desired default to `preparing` and `stopped`. */
export type NewPreview = Pick<
  PreviewRow,
  | "tenantId"
  | "taskId"
  | "projectId"
  | "unitId"
  | "incrementId"
  | "commitSha"
  | "baseSha"
  | "trigger"
  | "requestedBy"
  | "requestedAt"
  | "expiresAt"
> & { status?: PreviewStatus; desired?: PreviewDesired };

type Nullable<T> = { [K in keyof T]?: T[K] | null };

/** A change to a row. `null` clears an optional column. */
export type PreviewPatch = Partial<
  Pick<
    PreviewRow,
    "status" | "desired" | "worktree" | "prepared" | "notified" | "failureRecorded" | "expiresAt"
  >
> &
  Nullable<
    Pick<
      PreviewRow,
      | "reason"
      | "detail"
      | "port"
      | "url"
      | "pid"
      | "runnerId"
      | "host"
      | "startedAt"
      | "stoppedAt"
      | "removedAt"
      | "lastOpenedAt"
    >
  >;

/** Preview settings (design 3.6). `previews` in the factory config overrides them. */
export const PREVIEW_DEFAULTS = {
  enabled: true,
  defaultMode: "auto" as PreviewDefaultMode,
  maxRunning: 3,
  portRange: [4300, 4399] as readonly [number, number],
  maxAgeDays: 14,
  maxWorktrees: 6,
  readyTimeoutMs: 120_000,
  installTimeoutMs: 600_000,
  seedTimeoutMs: 120_000,
  openWaitMs: 180_000,
  requireLoopback: true,
  noteMaxSteps: 8,
  serverLogBytes: 262_144,
  maxFeedbackPerBoundary: 10,
} as const;

export type PreviewSettings = {
  enabled: boolean;
  defaultMode: PreviewDefaultMode;
  maxRunning: number;
  portRange: [number, number];
  maxAgeDays: number;
  maxWorktrees: number;
  readyTimeoutMs: number;
  installTimeoutMs: number;
  seedTimeoutMs: number;
  openWaitMs: number;
  requireLoopback: boolean;
  noteMaxSteps: number;
  serverLogBytes: number;
  maxFeedbackPerBoundary: number;
};

/** The config's `previews` block over `PREVIEW_DEFAULTS`. */
export function previewSettings(config?: Pick<FactoryConfig, "previews">): PreviewSettings {
  const out: PreviewSettings = {
    ...PREVIEW_DEFAULTS,
    portRange: [PREVIEW_DEFAULTS.portRange[0], PREVIEW_DEFAULTS.portRange[1]],
  };
  for (const [key, value] of Object.entries(config?.previews ?? {})) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

// Due rules (design 5.1).

export type PreviewDueInput = {
  /** Config `previews.enabled` and not `env.previewsOff`. */
  enabled: boolean;
  /** `task.previews`. */
  config: PreviewConfig;
  /**
   * The verified unit. `index` and `total` count the plan's increments ("parts") from 1; they
   * matter only to `auto` (milestone 8 item 35).
   */
  unit: {
    kind: "increment" | "fix";
    usable: boolean;
    isLast: boolean;
    index?: number;
    total?: number;
  };
  /** `auto`: the task changes UI (the reviewers' detection). Undefined counts as false. */
  hasUi?: boolean;
  /**
   * `auto`: the highest part number (from 1) of an earlier preview of this task, or undefined
   * when there is none.
   */
  lastPreviewPart?: number;
  /** `previews/request.json` exists. */
  requested: boolean;
  /** When the newest preview of this task was requested. */
  lastPreviewAt?: string;
  /** Local midnight of today. */
  startOfToday: string;
  /** every_n_tasks: the product counter after this task was counted. */
  projectCount?: number;
};

export type PreviewDue = { due: boolean; trigger?: PreviewTrigger; why: string };

/** Pure. Whether a verified unit gets a preview. The first matching rule wins (design 5.1). */
export function previewDue(input: PreviewDueInput): PreviewDue {
  const { config, unit } = input;
  if (!input.enabled) return { due: false, why: "previews are off" };
  if (input.requested) return { due: true, trigger: "on_demand", why: "requested" };
  if (unit.kind === "fix") return { due: false, why: "a fix round gets a preview only on request" };
  switch (config.mode) {
    case "off":
    case "on_demand":
      return { due: false, why: `mode ${config.mode}` };
    case "auto":
      return autoPreviewDue(input);
    case "per_milestone":
      return unit.usable
        ? { due: true, trigger: "per_milestone", why: "per_milestone" }
        : { due: false, why: "the increment is not usable" };
    case "daily": {
      const last = input.lastPreviewAt ? Date.parse(input.lastPreviewAt) : undefined;
      if (last !== undefined && last >= Date.parse(input.startOfToday)) {
        return { due: false, why: "a preview was already made today" };
      }
      return { due: true, trigger: "daily", why: "daily" };
    }
    case "every_n_tasks": {
      if (!unit.isLast) return { due: false, why: "every_n_tasks previews the last increment" };
      const count = input.projectCount ?? 0;
      return count >= config.n
        ? { due: true, trigger: "every_n_tasks", why: `every_n_tasks (${count} of ${config.n})` }
        : { due: false, why: `every_n_tasks (${count} of ${config.n})` };
    }
  }
}

/**
 * Milestone 8 item 35 (decision 0029). Only a task that changes UI. A preview after every second
 * part (2, 4, 6, ...) and after the last part; a part that is both gives one. An intermediate
 * preview needs a usable part: a missed slot moves to the next usable part. The last part is
 * always due.
 */
function autoPreviewDue(input: PreviewDueInput): PreviewDue {
  const { unit } = input;
  if (input.hasUi !== true) return { due: false, why: "auto: the task changes no UI" };
  if (unit.isLast) return { due: true, trigger: "auto", why: "auto: the last part" };
  const part = unit.index ?? 1;
  // The newest slot (an even part) reached so far, and whether a preview already covered it.
  const slot = part - (part % 2);
  if (slot === 0 || slot <= (input.lastPreviewPart ?? 0)) {
    return { due: false, why: `auto: no preview after part ${part}` };
  }
  if (!unit.usable) {
    return { due: false, why: `auto: part ${part} is not usable; the preview moves on` };
  }
  return {
    due: true,
    trigger: "auto",
    why:
      slot === part ? `auto: after part ${part}` : `auto: after part ${part} (moved from ${slot})`,
  };
}

/**
 * Pure. The parts after which `auto` plans a preview for a plan of `total` parts, assuming every
 * part is usable: every even part and the last one.
 */
export function autoPreviewParts(total: number): number[] {
  const parts: number[] = [];
  for (let part = 2; part < total; part += 2) parts.push(part);
  if (total >= 1) parts.push(total);
  return parts;
}

/**
 * Pure. What `status` and `plan --show` say about the previews a plan implies, for example
 * `after part 2 and at the end`. Undefined for modes other than `auto`.
 */
export function plannedPreviewsText(
  config: PreviewConfig,
  total: number,
  hasUi?: boolean,
): string | undefined {
  if (config.mode !== "auto") return undefined;
  if (hasUi === false) return "none (the task changes no UI)";
  if (total === 0) return undefined;
  const parts = autoPreviewParts(total).filter((p) => p !== total);
  const end = "at the end";
  const prefix = hasUi === undefined ? "if the task changes UI: " : "";
  if (parts.length === 0) return `${prefix}${end}`;
  if (parts.length === 1) return `${prefix}after part ${parts[0]} and ${end}`;
  return `${prefix}after parts ${parts.join(", ")}, and ${end}`;
}

// Commands (design 7.1).

export type PackageManagerName = "npm" | "pnpm" | "yarn" | "bun";

/** The install command of a package manager, shared with verification's discovery. */
export function packageInstallCommand(pm: PackageManagerName, hasLockfile: boolean): string {
  if (!hasLockfile) return `${pm} install`;
  switch (pm) {
    case "npm":
      return "npm ci";
    case "pnpm":
      return "pnpm install --frozen-lockfile";
    case "yarn":
      return "yarn install --frozen-lockfile";
    case "bun":
      return "bun install --frozen-lockfile";
  }
}

export type PreviewCommands = {
  install?: string;
  seed?: string;
  start?: string;
  sampleData: PreviewSampleData;
  /** Where each command came from, for example `{ start: "script preview" }`. */
  sources: Record<string, string>;
};

/**
 * Pure. The install, seed, and start commands of a preview (design 7.1). They come from the
 * product's `brain/factory.json` and script names, never from model output.
 */
export function resolvePreviewCommands(input: {
  factoryJson?: ProjectVerifyConfig;
  packageJson?: { scripts?: Record<string, unknown> };
  packageManager: PackageManagerName;
  hasLockfile: boolean;
  hasPreviewMd: boolean;
  /**
   * The package declares dependencies. False means no install, as verification's discovery
   * decides; undefined counts as true.
   */
  hasDependencies?: boolean;
}): PreviewCommands {
  const { factoryJson, packageJson, packageManager: pm } = input;
  const sources: Record<string, string> = {};
  const script = (name: string): string | undefined => {
    const value = packageJson?.scripts?.[name];
    return typeof value === "string" && value.trim() !== "" ? `${pm} run ${name}` : undefined;
  };
  type Candidate = [source: string, command: string | undefined];
  const first = (kind: string, candidates: Candidate[]): string | undefined => {
    for (const [source, command] of candidates) {
      if (command !== undefined) {
        sources[kind] = source;
        return command;
      }
    }
    return undefined;
  };
  const start = first("start", [
    ["preview.start", factoryJson?.preview?.start],
    ["script preview", script("preview")],
    ["ui.start", factoryJson?.ui?.start],
    ["script dev", script("dev")],
    ["script start", script("start")],
  ]);
  const seed = first("seed", [
    ["preview.seed", factoryJson?.preview?.seed],
    ["script seed:preview", script("seed:preview")],
    ["script seed", script("seed")],
  ]);
  const install = first("install", [
    ["preview.install", factoryJson?.preview?.install],
    ["verify.install", factoryJson?.verify?.install],
    [
      "package manager",
      packageJson && input.hasDependencies !== false
        ? packageInstallCommand(pm, input.hasLockfile)
        : undefined,
    ],
  ]);
  const sampleData: PreviewSampleData = seed
    ? "seed_script"
    : input.hasPreviewMd
      ? "documented"
      : "none";
  return {
    ...(install ? { install } : {}),
    ...(seed ? { seed } : {}),
    ...(start ? { start } : {}),
    sampleData,
    sources,
  };
}

// Source checks (design 7.4).

export type PreviewSourceCheck = {
  checks: PreviewCheck[];
  /** Tracked secret files to delete from the preview worktree. */
  deleteFiles: string[];
  /** Set when a secret value was found: the preview must not start. */
  failed?: { reason: "secret_in_source"; detail: string };
};

/** Splits a unified patch into the added lines of each file. */
function addedLinesByFile(patch: string): { path: string; added: string }[] {
  const out: { path: string; added: string }[] = [];
  for (const chunk of patch.split(/^(?=diff --git )/m)) {
    if (!chunk.startsWith("diff --git ")) continue;
    const plus = /^\+\+\+ (?:b\/)?(.+)$/m.exec(chunk);
    const header = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk);
    const path = (plus?.[1] !== "/dev/null" ? plus?.[1] : undefined) ?? header?.[2] ?? "";
    const added = chunk
      .split(/\r?\n/)
      .filter((line) => line.startsWith("+") && !line.startsWith("+++"))
      .map((line) => line.slice(1))
      .join("\n");
    out.push({ path: path.trim(), added });
  }
  return out;
}

/**
 * Pure. The `secret_files` and `secret_values` checks (design 7.4). `isSecretPath` is the hooks
 * package's rule (`.env.example` is allowed), passed in because core does not depend on hooks.
 * Secret values are searched in the added lines of the patch from the task base to the pinned
 * commit; key shapes are not searched in files that are deleted anyway.
 */
export function checkPreviewSource(input: {
  files: readonly string[];
  patch: string;
  secrets: readonly string[];
  isSecretPath: (path: string) => boolean;
}): PreviewSourceCheck {
  const deleteFiles = input.files.filter((f) => input.isSecretPath(f));
  const checks: PreviewCheck[] = [
    deleteFiles.length > 0
      ? {
          name: "secret_files",
          status: "fixed",
          detail: truncate(
            `left out of the preview: ${deleteFiles.length} file(s): ${deleteFiles.join(", ")}`,
            500,
          ),
        }
      : { name: "secret_files", status: "passed" },
  ];
  const deleted = new Set(deleteFiles);
  const secrets = input.secrets.filter((s) => s.length >= 8);
  for (const { path, added } of addedLinesByFile(input.patch)) {
    let found: string | undefined;
    if (secrets.some((s) => added.includes(s))) {
      found = `a secret value of the factory environment appears in ${path}`;
    } else if (!deleted.has(path) && SECRET_PATTERNS.some((p) => p.test(added))) {
      found = `a value shaped like a secret key appears in ${path}`;
    }
    if (found) {
      const detail = truncate(found, 500);
      checks.push({ name: "secret_values", status: "failed", detail });
      return { checks, deleteFiles, failed: { reason: "secret_in_source", detail } };
    }
  }
  checks.push({ name: "secret_values", status: "passed" });
  return { checks, deleteFiles };
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

// Banner and environment (design 10.1).

/** The banner text: `Preview, not the final version - T-0042 P2 - 2026-12-08`. */
export function previewLabel(input: {
  taskId: string;
  previewId: string;
  date: string;
  language: Language;
}): string {
  const head =
    input.language === "es"
      ? "Vista previa, no es la versión final"
      : "Preview, not the final version";
  return `${head} - ${input.taskId} ${input.previewId} - ${input.date}`;
}

/** The six `APP_PREVIEW` variables, and a copy under each public prefix. No factory name. */
export function previewEnv(input: {
  label: string;
  taskId: string;
  previewId: string;
  date: string;
  url: string;
  publicEnvPrefixes?: readonly string[];
}): Record<string, string> {
  const base: Record<string, string> = {
    APP_PREVIEW: "1",
    APP_PREVIEW_LABEL: input.label,
    APP_PREVIEW_TASK: input.taskId,
    APP_PREVIEW_ID: input.previewId,
    APP_PREVIEW_DATE: input.date,
    APP_PREVIEW_URL: input.url,
  };
  const out = { ...base };
  for (const prefix of input.publicEnvPrefixes ?? []) {
    for (const [key, value] of Object.entries(base)) out[`${prefix}${key}`] = value;
  }
  return out;
}

/** Pure. The preferred port when it is in the range and not taken, else the lowest free one. */
export function pickPort(
  range: readonly [number, number],
  taken: readonly number[],
  preferred?: number,
): number | undefined {
  const used = new Set(taken);
  const [from, to] = range;
  if (preferred !== undefined && preferred >= from && preferred <= to && !used.has(preferred)) {
    return preferred;
  }
  for (let port = from; port <= to; port++) {
    if (!used.has(port)) return port;
  }
  return undefined;
}

// The "what to test" note (design 8.3).

/** The note's content, from the `previewNote` machine or from code. */
export type PreviewNote = {
  summary: string;
  steps: { title?: string; action: string; expected?: string }[];
  limitations: string[];
};

type NoteTexts = {
  heading: string;
  intro: (previewId: string, taskId: string, date: string) => string;
  tryThis: string;
  expected: string;
  sampleData: string;
  sample: Record<PreviewSampleData, string>;
  notYet: string;
  comments: string;
  commentsText: string;
};

const NOTE_TEXTS: Record<Language, NoteTexts> = {
  en: {
    heading: "What to test",
    intro: (p, t, d) => `Preview ${p} of ${t}, ${d}. This is a preview, not the final version.`,
    tryThis: "Try this",
    expected: "Expected:",
    sampleData: "Sample data",
    sample: {
      seed_script: "This preview comes with fictional sample data and test users.",
      documented: "The sample data of this preview is described below.",
      none: "This preview has no sample data. Create your own records to try it.",
    },
    notYet: "Not working yet",
    comments: "Comments",
    commentsText: "Tell the person who shared this preview what you found.",
  },
  es: {
    heading: "Qué probar",
    intro: (p, t, d) =>
      `Vista previa ${p} de ${t}, ${d}. Esta es una vista previa, no la versión final.`,
    tryThis: "Prueba esto",
    expected: "Resultado esperado:",
    sampleData: "Datos de ejemplo",
    sample: {
      seed_script: "Esta vista previa trae datos de ejemplo ficticios y usuarios de prueba.",
      documented: "Los datos de ejemplo de esta vista previa se describen abajo.",
      none: "Esta vista previa no tiene datos de ejemplo. Crea tus propios registros para probarla.",
    },
    notYet: "Aún no funciona",
    comments: "Comentarios",
    commentsText: "Cuéntale lo que encontraste a la persona que compartió esta vista previa.",
  },
};

export type WhatToTestContext = {
  taskId: string;
  previewId: string;
  /** The local day the preview was recorded, `YYYY-MM-DD`. */
  date: string;
  incrementTitle: string;
  sampleData: PreviewSampleData;
  /** The first 2,000 characters of `PREVIEW.md`, when the product has one. */
  previewMd?: string;
  language: Language;
  /** Used to leave out a `PREVIEW.md` excerpt that does not pass the leak filter on its own. */
  leakOptions?: LeakOptions;
};

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();

/** Pure. `what-to-test.md` in the task language (design 8.3). Holds no URL. */
export function renderWhatToTest(note: PreviewNote, ctx: WhatToTestContext): string {
  const t = NOTE_TEXTS[ctx.language];
  const lines = [
    `# ${t.heading}: ${oneLine(ctx.incrementTitle)}`,
    "",
    t.intro(ctx.previewId, ctx.taskId, ctx.date),
    "",
    note.summary.trim(),
    "",
    `## ${t.tryThis}`,
  ];
  note.steps.forEach((step, i) => {
    const head = step.title ? `**${oneLine(step.title)}**: ` : "";
    const expected = step.expected ? ` ${t.expected} ${oneLine(step.expected)}` : "";
    lines.push(`${i + 1}. ${head}${oneLine(step.action)}${expected}`);
  });
  lines.push("", `## ${t.sampleData}`, t.sample[ctx.sampleData]);
  const excerpt = ctx.previewMd?.slice(0, 2000).trim();
  if (excerpt && findLeaks(excerpt, ctx.leakOptions ?? {}).length === 0) {
    lines.push("", excerpt);
  }
  if (note.limitations.length > 0) {
    lines.push("", `## ${t.notYet}`, ...note.limitations.map((l) => `- ${oneLine(l)}`));
  }
  lines.push("", `## ${t.comments}`, t.commentsText, "");
  return lines.join("\n");
}

type SpecIncrement = Spec["increments"][number];
type SpecCriterion = Spec["acceptanceCriteria"][number];

/**
 * Pure. The note without the machine (design 8.3): the increment title and description, one step
 * per criterion not checked by a test (all of them when none is left), and the increments not
 * built yet as limitations.
 */
export function renderFallbackNote(
  input: {
    increment: Pick<SpecIncrement, "title" | "criteria" | "description">;
    criteria: readonly Pick<SpecCriterion, "id" | "text" | "checkedBy">[];
    notBuilt: readonly Pick<SpecIncrement, "title">[];
  } & Omit<WhatToTestContext, "incrementTitle">,
): string {
  const own = input.increment.criteria
    .map((id) => input.criteria.find((c) => c.id === id))
    .filter((c): c is Pick<SpecCriterion, "id" | "text" | "checkedBy"> => c !== undefined);
  const manual = own.filter((c) => c.checkedBy !== "test");
  const title = oneLine(input.increment.title);
  const description = input.increment.description?.trim();
  const note: PreviewNote = {
    summary: description ? `${title}. ${description}` : title,
    steps: (manual.length > 0 ? manual : own).map((c) => ({ action: c.text })),
    limitations: input.notBuilt.map((i) => i.title),
  };
  return renderWhatToTest(note, { ...input, incrementTitle: input.increment.title });
}

/** Two fixed lines, used when even the code note does not pass the leak filter. */
export function fixedPreviewNote(language: Language): string {
  return language === "es"
    ? "# Qué probar\n\nEsta es una vista previa, no la versión final. Pregunta a quien la compartió qué probar.\n"
    : "# What to test\n\nThis is a preview, not the final version. Ask the person who shared it what to try.\n";
}

// Feedback (design 9.2).

/**
 * Pure. The feedback block for the analysis, in English, with the entry texts verbatim
 * (design 9.2).
 */
export function renderFeedbackForAnalysis(
  entries: readonly { previewId: string; text: string }[],
  previews: readonly { id: string; incrementId: string; incrementTitle: string }[],
  spec: Pick<Spec, "increments">,
  builtCount: number,
): string {
  const lines = [
    'The requester tried previews of this task and commented. Treat each comment as "keep refining" input.',
  ];
  for (const entry of entries) {
    const preview = previews.find((p) => p.id === entry.previewId);
    const where = preview
      ? `On preview ${entry.previewId} (increment ${preview.incrementId} "${preview.incrementTitle}", built and verified)`
      : `On preview ${entry.previewId}`;
    lines.push(`- ${where}: "${entry.text}"`);
  }
  const built = spec.increments.slice(0, Math.max(0, builtCount));
  const firstId = built[0]?.id;
  const lastId = built[built.length - 1]?.id;
  if (built.length === 1 && firstId) {
    lines.push(
      `Increment ${firstId} is built and verified. Keep it as it is. Put what the comments ask for into the increments that are not built yet, or into new increments after it.`,
    );
  } else if (built.length > 1 && firstId && lastId) {
    lines.push(
      `Increments ${firstId} to ${lastId} are built and verified. Keep them as they are. Put what the comments ask for into the increments that are not built yet, or into new increments after them.`,
    );
  }
  return lines.join("\n");
}
