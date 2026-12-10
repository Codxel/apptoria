import { z } from "zod";
import type { FactoryConfig } from "./config.js";
import { commitLineProblems } from "./delivery.js";

/**
 * File turns (milestone 7 design sections 3.2, 3.3, 5.1, 5.2, and 5.6): the tasks of one product
 * take turns on the files their plans name. Everything here is pure; the store and the
 * orchestrator call it.
 */

export const CLAIM_STATUSES = ["waiting", "holding", "released"] as const;
export const ClaimStatusSchema = z.enum(CLAIM_STATUSES);
export type ClaimStatus = z.infer<typeof ClaimStatusSchema>;

export const ClaimEntrySchema = z.strictObject({
  /** As the plan wrote it, after normalization (5.1), for display. */
  path: z.string().min(1).max(400),
  /** The comparison key: `path` in NFC, lower case. */
  key: z.string().min(1).max(400),
  kind: z.enum(["file", "folder"]),
  /** `plan`: from affectedFiles. `built`: a file the task changed that the plan did not list. */
  source: z.enum(["plan", "built"]),
});
export type ClaimEntry = z.infer<typeof ClaimEntrySchema>;

export const FileClaimSchema = z.strictObject({
  tenantId: z.string(),
  taskId: z.string(),
  projectId: z.string(),
  seq: z.number().int().min(1),
  status: ClaimStatusSchema,
  entries: z.array(ClaimEntrySchema).max(400),
  planVersion: z.number().int().min(1),
  queuedAt: z.iso.datetime(),
  turnAt: z.iso.datetime().optional(),
  releasedAt: z.iso.datetime().optional(),
  releaseReason: z.enum(["merged", "cancelled"]).optional(),
  skippedBy: z.string().optional(),
  skippedAt: z.iso.datetime().optional(),
  staleNotifiedAt: z.iso.datetime().optional(),
});
export type FileClaim = z.infer<typeof FileClaimSchema>;

export const CLAIM_DROP_REASONS = [
  "shared_file",
  "brain",
  "invalid",
  "duplicate",
  "over_limit",
  "repo_root",
] as const;
export type ClaimDropReason = (typeof CLAIM_DROP_REASONS)[number];

/** `01-spec/claim.json`. */
export const ClaimFileSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  planVersion: z.number().int().min(1),
  entries: z.array(ClaimEntrySchema),
  /** Plan paths that hold nothing, each with its reason. */
  dropped: z.array(z.strictObject({ path: z.string(), reason: z.enum(CLAIM_DROP_REASONS) })),
  /** The product's shared files used for this check. */
  sharedFiles: z.array(z.string()),
  createdAt: z.iso.datetime(),
});
export type ClaimFile = z.infer<typeof ClaimFileSchema>;

/** One task ahead that makes a task wait, with the entries they have in common. */
export type ClaimBlocker = {
  taskId: string;
  seq: number;
  status: "waiting" | "holding";
  paths: string[];
};

export const TURN_CHANGE_STATUSES = ["added", "modified", "deleted", "renamed"] as const;

/** `01-spec/turn.json`: the build start (design 3.3). */
export const TurnStartSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  planVersion: z.number().int().min(1),
  waited: z.boolean(),
  /** Tasks it waited behind, when it waited. */
  behind: z.array(z.string()),
  skippedBy: z.string().optional(),
  /** The commit the plan was written against, and the default branch tip the build starts from. */
  planBaseSha: z.string(),
  startBaseSha: z.string(),
  /** The branch was moved to startBaseSha. */
  refreshed: z.boolean(),
  /** Tasks whose merges lie between the two commits, from the merge subjects. */
  mergedTasks: z.array(z.string()),
  /** Plan entries changed between the two commits. */
  changed: z.array(
    z.strictObject({
      path: z.string(),
      status: z.enum(TURN_CHANGE_STATUSES),
      additions: z.number().int().min(0),
      deletions: z.number().int().min(0),
    }),
  ),
  /** Empty when the plan still holds. Each line is a sentence for the analysis (5.6). */
  invalid: z.array(z.string()),
  note: z.strictObject({
    written: z.boolean(),
    chars: z.number().int().min(0),
    truncated: z.boolean(),
  }),
  startedAt: z.iso.datetime(),
});
export type TurnStart = z.infer<typeof TurnStartSchema>;

/** Defaults of the `turns` block of the factory config (design 3.6). */
export const TURN_DEFAULTS = {
  enabled: true,
  maxEntries: 200,
  noteMaxChars: 12_000,
  noteMaxFileChars: 3_000,
  maxReplans: 1,
  staleNoticeHours: 24,
} as const;

export type TurnSettings = {
  enabled: boolean;
  maxEntries: number;
  noteMaxChars: number;
  noteMaxFileChars: number;
  maxReplans: number;
  staleNoticeHours: number;
};

/** The `turns` block of the config over its defaults. */
export function turnSettings(config: Pick<FactoryConfig, "turns">): TurnSettings {
  const out: TurnSettings = { ...TURN_DEFAULTS };
  for (const [key, value] of Object.entries(config.turns ?? {})) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** The comparison key of a normalized path (design 5.1 step 6), the same on every platform. */
export function pathKey(path: string): string {
  return path.normalize("NFC").toLowerCase();
}

export type NormalizedPlanPath =
  | { ok: true; path: string; key: string; kind: "file" | "folder" }
  | { ok: false; reason: "invalid" | "repo_root" | "brain"; detail: string };

/** Every folder key that holds a tracked file: `src` and `src/api` for `src/api/a.ts`. */
export function trackedFolderKeys(trackedFiles: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const file of trackedFiles) {
    const parts = pathKey(file.replaceAll("\\", "/")).split("/");
    for (let i = 1; i < parts.length; i++) out.add(parts.slice(0, i).join("/"));
  }
  return out;
}

/** A control character (code points 0 to 31, and 127). */
function hasControl(text: string): boolean {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (code < 32 || code === 127) return true;
  }
  return false;
}
const GLOB = /[*?{]/;
/**
 * A Next.js route segment kept as a literal folder name (milestone 8 design item 6): `[id]`,
 * `[...slug]`, or `[[...slug]]`, with a name of letters, digits, `_`, and `-`.
 */
export const ROUTE_SEGMENT = /^(?:\[(?:\.\.\.)?[A-Za-z0-9_-]+\]|\[\[\.\.\.[A-Za-z0-9_-]+\]\])$/;

/** True when the path has a glob character (`*`, `?`, `{`) or a `[` outside a route segment. */
export function hasPlanGlob(path: string): boolean {
  if (GLOB.test(path)) return true;
  return path.split("/").some((segment) => segment.includes("[") && !ROUTE_SEGMENT.test(segment));
}

/**
 * One string of `affectedFiles` as a claim entry, or why it holds nothing (design 5.1). Pure.
 * `folders` are the folder keys that hold tracked files (`trackedFolderKeys`): a plan that names an
 * existing folder without the slash still claims the folder.
 */
export function normalizePlanPath(
  raw: string,
  folders: ReadonlySet<string> | readonly string[] = new Set<string>(),
): NormalizedPlanPath {
  const folderKeys = folders instanceof Set ? folders : trackedFolderKeys(folders as string[]);
  const refuse = (reason: "invalid" | "repo_root" | "brain", detail: string) =>
    ({ ok: false, reason, detail }) as const;
  // Step 1.
  let p = raw.trim();
  if (p.length === 0) return refuse("invalid", "the path is empty");
  if (hasControl(p)) return refuse("invalid", "the path has a control character");
  p = p.replaceAll("\\", "/");
  while (p.includes("//")) p = p.replaceAll("//", "/");
  if (p.startsWith("/")) return refuse("invalid", "the path is absolute");
  if (/^[A-Za-z]:/.test(p)) return refuse("invalid", "the path has a drive letter");
  // Step 2.
  let folder = false;
  for (;;) {
    if (p.endsWith("/**")) p = p.slice(0, -3);
    else if (p.endsWith("/*")) p = p.slice(0, -2);
    else if (p.endsWith("/")) p = p.slice(0, -1);
    else break;
    folder = true;
  }
  while (p.startsWith("./")) p = p.slice(2);
  if (hasPlanGlob(p)) {
    return refuse(
      "invalid",
      "globs are not allowed; name files or a folder ([id], [...slug], and [[...slug]] route folders are fine)",
    );
  }
  // Step 4 (before the segment checks: `.` is the repository root, not a bad segment).
  const segments = p.split("/").filter((s) => s !== ".");
  p = segments.join("/");
  if (p.length === 0) return refuse("repo_root", "the repository root cannot be claimed");
  // Step 3.
  if (segments.includes("..")) return refuse("invalid", "the path leaves the repository (..)");
  if (segments.some((s) => s.toLowerCase() === ".git")) {
    return refuse("invalid", "the path is inside .git");
  }
  if (p.length > 400) return refuse("invalid", "the path is longer than 400 characters");
  // Step 5.
  if ((segments[0] ?? "").toLowerCase() === "brain") {
    return refuse("brain", "brain/ is not product code; no task writes there");
  }
  // Steps 6 and 7.
  const key = pathKey(p);
  const kind = folder || folderKeys.has(key) ? "folder" : "file";
  return { ok: true, path: p, key, kind };
}

/**
 * The claim entries of a plan (design 5.1): normalized, without the product's shared files,
 * without duplicates by key, at most `maxEntries`. Pure.
 */
export function planClaimEntries(input: {
  affectedFiles: readonly string[];
  shared: readonly string[];
  trackedFiles: readonly string[];
  maxEntries?: number;
}): { entries: ClaimEntry[]; dropped: { path: string; reason: ClaimDropReason }[] } {
  const max = input.maxEntries ?? TURN_DEFAULTS.maxEntries;
  const folders = trackedFolderKeys(input.trackedFiles);
  const shared = new Set(input.shared.map((s) => pathKey(s.replaceAll("\\", "/"))));
  const entries: ClaimEntry[] = [];
  const dropped: { path: string; reason: ClaimDropReason }[] = [];
  const seen = new Set<string>();
  for (const raw of input.affectedFiles) {
    const n = normalizePlanPath(raw, folders);
    if (!n.ok) {
      dropped.push({ path: raw, reason: n.reason });
      continue;
    }
    if (n.kind === "file" && shared.has(n.key)) {
      dropped.push({ path: n.path, reason: "shared_file" });
      continue;
    }
    if (seen.has(n.key)) {
      dropped.push({ path: n.path, reason: "duplicate" });
      continue;
    }
    if (entries.length >= max) {
      dropped.push({ path: n.path, reason: "over_limit" });
      continue;
    }
    seen.add(n.key);
    entries.push({ path: n.path, key: n.key, kind: n.kind, source: "plan" });
  }
  return { entries, dropped };
}

type Overlappable = Pick<ClaimEntry, "key" | "kind">;

/** Whether two entries overlap (design 5.2). Pure. */
export function entriesOverlap(a: Overlappable, b: Overlappable): boolean {
  if (a.kind === "file" && b.kind === "file") return a.key === b.key;
  const inside = (folder: string, other: string) =>
    other === folder || other.startsWith(`${folder}/`);
  if (a.kind === "folder" && inside(a.key, b.key)) return true;
  if (b.kind === "folder" && inside(b.key, a.key)) return true;
  return false;
}

/** The paths of `entries` that overlap any entry of `other`, in order, once each. */
export function commonPaths(
  entries: readonly ClaimEntry[],
  other: readonly Overlappable[],
): string[] {
  const out: string[] = [];
  for (const e of entries) {
    if (other.some((o) => entriesOverlap(e, o)) && !out.includes(e.path)) out.push(e.path);
  }
  return out;
}

type ClaimLike = Pick<FileClaim, "taskId" | "projectId" | "seq" | "status" | "entries">;

/**
 * The open claims of the same product ahead of the candidate that overlap it, in line order
 * (design 5.2). A task waits exactly when this is not empty. Pure.
 */
export function claimBlockers(
  candidate: Pick<FileClaim, "taskId" | "projectId" | "entries"> & { seq?: number },
  ahead: readonly ClaimLike[],
): ClaimBlocker[] {
  const out: ClaimBlocker[] = [];
  const sorted = [...ahead].sort((a, b) => a.seq - b.seq);
  for (const claim of sorted) {
    if (claim.taskId === candidate.taskId || claim.projectId !== candidate.projectId) continue;
    if (claim.status === "released") continue;
    if (candidate.seq !== undefined && claim.seq >= candidate.seq) continue;
    const paths = commonPaths(candidate.entries, claim.entries);
    if (paths.length === 0) continue;
    out.push({ taskId: claim.taskId, seq: claim.seq, status: claim.status, paths });
  }
  return out;
}

/** One file changed between the plan's base and the default branch tip (`ProjectHost.compare`). */
export type TurnChange = {
  path: string;
  oldPath?: string;
  status: (typeof TURN_CHANGE_STATUSES)[number];
  additions: number;
  deletions: number;
};

/**
 * Whether the plan still holds after the default branch moved (design 5.6 step 5). Pure. Returns
 * one sentence per reason (V1 a file entry deleted or renamed away, V2 a file entry created by
 * another change, V3 a folder entry emptied), empty when the plan holds. `by` names who changed
 * the default branch ("T-0041"), for the sentences.
 */
export function planValidity(input: {
  entries: readonly ClaimEntry[];
  changes: readonly TurnChange[];
  trackedAfter: readonly string[];
  by?: string;
}): string[] {
  const by = input.by ? ` by ${input.by}` : " on the default branch";
  const reasons: string[] = [];
  const afterKeys = input.trackedAfter.map((f) => pathKey(f.replaceAll("\\", "/")));
  for (const entry of input.entries) {
    if (entry.source !== "plan") continue;
    if (entry.kind === "file") {
      const gone = input.changes.some(
        (c) =>
          (c.status === "deleted" && pathKey(c.path) === entry.key) ||
          (c.status === "renamed" && c.oldPath !== undefined && pathKey(c.oldPath) === entry.key),
      );
      if (gone) {
        reasons.push(`${entry.path} was deleted or renamed${by}`);
        continue;
      }
      const created = input.changes.some(
        (c) => (c.status === "added" || c.status === "renamed") && pathKey(c.path) === entry.key,
      );
      if (created) reasons.push(`${entry.path} was created${by}`);
      continue;
    }
    const under = (key: string) => key === entry.key || key.startsWith(`${entry.key}/`);
    const removed = input.changes.some(
      (c) =>
        (c.status === "deleted" && under(pathKey(c.path))) ||
        (c.status === "renamed" && c.oldPath !== undefined && under(pathKey(c.oldPath))),
    );
    if (removed && !afterKeys.some(under)) {
      reasons.push(`the folder ${entry.path}/ has no files anymore after the changes${by}`);
    }
  }
  return reasons;
}

/** Splits a unified patch into one chunk per file, keyed by the new path (`b/...`). */
function patchByFile(patch: string): Map<string, string> {
  const out = new Map<string, string>();
  const chunks = patch.split(/^(?=diff --git )/m);
  for (const chunk of chunks) {
    if (!chunk.startsWith("diff --git ")) continue;
    const header = chunk.slice(0, chunk.indexOf("\n") === -1 ? undefined : chunk.indexOf("\n"));
    const match = / b\/(.+)$/.exec(header);
    const path = match?.[1];
    if (path !== undefined) out.set(pathKey(path), chunk.replace(/\r\n/g, "\n"));
  }
  return out;
}

/** Who changed the default branch, for a note line: one task with its subject, several, or none. */
function byText(mergedTasks: readonly { taskId: string; subject?: string }[]): string {
  if (mergedTasks.length === 0) return "on the default branch";
  if (mergedTasks.length === 1) {
    const only = mergedTasks[0] as { taskId: string; subject?: string };
    return only.subject ? `by ${only.taskId} (${only.subject})` : `by ${only.taskId}`;
  }
  return `by ${mergedTasks.map((t) => t.taskId).join(", ")}`;
}

/**
 * `01-spec/turn-note.md` (design 5.6 step 7): one line per changed plan file, then the patch, at
 * most `noteMaxFileChars` per file and `noteMaxChars` in all, with a line that says to open the
 * file when a part was cut. Pure.
 */
export function renderTurnNote(input: {
  changes: readonly TurnChange[];
  patch: string;
  mergedTasks: readonly { taskId: string; subject?: string }[];
  noteMaxChars?: number;
  noteMaxFileChars?: number;
}): { text: string; chars: number; truncated: boolean } {
  const maxAll = input.noteMaxChars ?? TURN_DEFAULTS.noteMaxChars;
  const maxFile = input.noteMaxFileChars ?? TURN_DEFAULTS.noteMaxFileChars;
  const by = byText(input.mergedTasks);
  const lines = input.changes.map(
    (c) =>
      `- ${c.path}: ${c.status} ${by}, +${c.additions} -${c.deletions}${c.oldPath ? ` (was ${c.oldPath})` : ""}`,
  );
  const parts = [lines.join("\n")];
  const chunks = patchByFile(input.patch);
  let truncated = false;
  let used = parts[0]?.length ?? 0;
  const cutLine = (path: string) => `(cut here: open ${path} to see the rest)`;
  for (const c of input.changes) {
    const chunk = chunks.get(pathKey(c.path));
    if (chunk === undefined) continue;
    let body = chunk.trimEnd();
    if (body.length > maxFile) {
      body = `${body.slice(0, maxFile)}\n${cutLine(c.path)}`;
      truncated = true;
    }
    if (used + body.length + 2 > maxAll) {
      const room = maxAll - used - 2 - cutLine(c.path).length - 1;
      if (room > 0) parts.push(`${body.slice(0, room)}\n${cutLine(c.path)}`);
      else parts.push(cutLine(c.path));
      truncated = true;
      used = maxAll;
      break;
    }
    parts.push(body);
    used += body.length + 2;
  }
  const text = `${parts.join("\n\n")}\n`;
  return { text, chars: text.length, truncated };
}

/**
 * The fixed feedback for the analysis when the plan no longer fits the default branch (design
 * 5.6 step 6). Pure.
 */
export function renderReplanFeedback(reasons: readonly string[]): string {
  return [
    "The default branch changed while this task waited for its turn, and parts of the plan no longer hold:",
    ...reasons.map((r) => `- ${r}`),
    "Update the plan for the repository as it is now. Keep the scope and the acceptance criteria; change only what these facts require, including the expected files.",
  ].join("\n");
}

/** The merge message when the task title cannot appear in the product history. */
export const NEUTRAL_MERGE_MESSAGE = "Merge changes";

/**
 * The message of a task's merge into the default branch (milestone 8 item 24): `Merge: <title>`
 * without task ids, or `NEUTRAL_MERGE_MESSAGE` when the title still breaks a delivery rule. The
 * task id stays in the audit log and the decision record. Pure.
 */
export function taskMergeMessage(title: string, extraTerms: readonly string[] = []): string {
  const clean = title
    .replace(/\(\s*T-\d{3,}\s*\)/gi, "")
    .replace(/\bT-\d{3,}\b:?/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (clean === "" || commitLineProblems(clean, extraTerms).length > 0) {
    return NEUTRAL_MERGE_MESSAGE;
  }
  return `Merge: ${clean}`;
}

/** Task ids from merge subjects written before milestone 8 (`Merge T-0041: ...`), in order, once each. */
export function mergedTaskIds(subjects: readonly string[]): string[] {
  const out: string[] = [];
  for (const subject of subjects) {
    const match = /^Merge (T-\d{4,}):/.exec(subject);
    const id = match?.[1];
    if (id !== undefined && !out.includes(id)) out.push(id);
  }
  return out;
}
