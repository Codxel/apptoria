import { z } from "zod";
import type { FactoryConfig } from "./config.js";
import { type SharedFileRule, SharedFileRuleNameSchema, sharedRuleOf } from "./shared-files.js";
import { pathKey } from "./turns.js";

/**
 * Merge-time sync (milestone 7 design 3.4, 5.9, 6.2, and 6.7): what to do when the default branch
 * moved after a change was reviewed. Everything here is pure.
 */

export const SYNC_KINDS = ["clean", "shared", "integrate"] as const;
export const SYNC_STATUSES = [
  "started",
  "merged",
  "conflicted",
  "verified",
  "integrated",
  "abandoned",
] as const;
export const SYNC_INTEGRATE_REASONS = [
  "common_files",
  "merge_conflict",
  "combine_refused",
  "regenerate_failed",
  "install_failed",
  "tests_failed",
] as const;
export type SyncKind = (typeof SYNC_KINDS)[number];
export type SyncStatus = (typeof SYNC_STATUSES)[number];
export type SyncIntegrateReason = (typeof SYNC_INTEGRATE_REASONS)[number];

/** `06-risk/sync/round-<R>/sync.json` (design 3.4), rewritten at each step of the sync. */
export const SyncRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  /** The verdict round the sync opened (`verdict-<round>.json`, fix unit `R<round>`). */
  round: z.number().int().min(2),
  /** The n-th sync of the task. */
  n: z.number().int().min(1),
  trigger: z.enum(["risk", "automerge", "approve"]),
  kind: z.enum(SYNC_KINDS),
  status: z.enum(SYNC_STATUSES),
  /** R: what the reviewers and the approver saw. */
  reviewedHeadSha: z.string(),
  reviewedRound: z.number().int().min(1),
  /** The merge base of R and the default branch. */
  oldBaseSha: z.string(),
  defaultBranch: z.string(),
  /** M: the default branch tip that was merged in. */
  defaultSha: z.string(),
  /** H: the merge commit made by code; absent while a merge is in progress. */
  syncedHeadSha: z.string().optional(),
  /** Files of the change (oldBase..R). */
  mine: z.array(z.string()),
  /** Files changed in the default branch (oldBase..M). */
  theirs: z.array(z.string()),
  common: z.array(z.string()),
  shared: z.array(
    z.strictObject({
      path: z.string(),
      rule: SharedFileRuleNameSchema,
      result: z.enum(["combined", "regenerated", "refused"]),
      detail: z.string().max(500).optional(),
    }),
  ),
  /** Unmerged paths when the merge stopped. */
  conflicts: z.array(z.string()),
  integrateReason: z.enum(SYNC_INTEGRATE_REASONS).optional(),
  install: z
    .strictObject({
      command: z.string(),
      exitCode: z.number().int().nullable(),
      durationMs: z.number().int().min(0),
    })
    .optional(),
  /** True once a builder run worked on this round. */
  builder: z.boolean(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
});
export type SyncRecord = z.infer<typeof SyncRecordSchema>;

/** Defaults of the `sync` block of the factory config (design 3.6). */
export const SYNC_DEFAULTS = {
  enabled: true,
  maxPerTask: 3,
  lockWaitMs: 60_000,
  installTimeoutMs: 600_000,
} as const;

export type SyncSettings = {
  enabled: boolean;
  maxPerTask: number;
  lockWaitMs: number;
  installTimeoutMs: number;
};

/** The `sync` block of the config over its defaults. */
export function syncSettings(config: Pick<FactoryConfig, "sync">): SyncSettings {
  const out: SyncSettings = { ...SYNC_DEFAULTS };
  for (const [key, value] of Object.entries(config.sync ?? {})) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

/** The product file that holds the verification commands; a change to it is never brain-only. */
export const FACTORY_JSON_PATH = "brain/factory.json";

/**
 * Whether every changed path is under `brain/` and none is `brain/factory.json` (design 6.2 case
 * a'). False for an empty list. Pure.
 */
export function isBrainOnly(paths: readonly string[]): boolean {
  if (paths.length === 0) return false;
  return paths.every((p) => {
    const key = pathKey(p.replaceAll("\\", "/"));
    return key.startsWith("brain/") && key !== FACTORY_JSON_PATH;
  });
}

export type SyncClassification =
  | { kind: "up_to_date" }
  | { kind: "brain_only" }
  | { kind: "clean"; common: [] }
  | { kind: "shared"; common: string[]; shared: SharedFileRule[] }
  | { kind: "integrate"; common: string[]; shared: SharedFileRule[] };

/**
 * Classifies a moved default branch (design 6.2). `mine` and `theirs` hold both names of a rename.
 * Paths are compared by key. Pure.
 */
export function classifySync(input: {
  mine: readonly string[];
  theirs: readonly string[];
  shared: readonly SharedFileRule[];
}): SyncClassification {
  if (input.theirs.length === 0) return { kind: "up_to_date" };
  if (isBrainOnly(input.theirs)) return { kind: "brain_only" };
  const theirKeys = new Set(input.theirs.map((p) => pathKey(p.replaceAll("\\", "/"))));
  const common: string[] = [];
  const seen = new Set<string>();
  for (const p of input.mine) {
    const key = pathKey(p.replaceAll("\\", "/"));
    if (theirKeys.has(key) && !seen.has(key)) {
      seen.add(key);
      common.push(p);
    }
  }
  if (common.length === 0) return { kind: "clean", common: [] };
  const shared: SharedFileRule[] = [];
  let allShared = true;
  for (const p of common) {
    const rule = sharedRuleOf(input.shared, p);
    if (rule) shared.push({ path: p, rule: rule.rule });
    else allShared = false;
  }
  return allShared ? { kind: "shared", common, shared } : { kind: "integrate", common, shared };
}

/**
 * The files of the change the reviewers see in the round after an integration (design 6.7): those
 * whose content at the integrated head differs from the reviewed head. Pure.
 */
export function reviewDelta(input: {
  files: readonly string[];
  changedSinceReviewed: readonly string[];
}): string[] {
  const changed = new Set(input.changedSinceReviewed.map((p) => pathKey(p)));
  return input.files.filter((f) => changed.has(pathKey(f)));
}

/**
 * The reflog action the builder's git processes run with (`GIT_REFLOG_ACTION`, milestone 8 item
 * 25). It reaches only the local reflog, never a commit, and tells the builder's ref moves apart
 * from the Operator's when both use the product repo's own identity.
 */
export const BUILDER_REFLOG_ACTION = "task-builder";

/**
 * The tripwire after a builder step (design 5.9): true when the default branch went backwards or
 * was rewritten, a first-parent commit of the move is a commit of this task's own branch or
 * merges one in (a second parent of the task's work), the branch's reflog shows a move made with
 * the builder's reflog action, or a commit that is not a merge was made with the builder's
 * identity. Since milestone 8 (item 25) the builder and the factory's merges share the product's
 * neutral author, so a merge commit with that identity is the factory's. When the builder's
 * identity is also the product repo's own one (`operatorEmail`, the default), the identity tells
 * nothing about who made a commit: the reflog decides instead, so a commit by the Operator does
 * not stop the task. Without a reflog (`branchLog` undefined) the identity rule applies, and the
 * check fails closed. Pure.
 */
export function builderMovedDefaultBranch(input: {
  moves: {
    forward: boolean;
    commits: readonly { sha: string; committerEmail: string; parents?: readonly string[] }[];
  };
  builderEmail: string;
  ownCommits?: readonly string[];
  /** The product repo's own git email, when it has one. */
  operatorEmail?: string | undefined;
  /** The reflog subjects of the default branch for this move, when it has a reflog. */
  branchLog?: readonly string[] | undefined;
}): boolean {
  if (!input.moves.forward) return true;
  if (input.branchLog?.some((s) => s.startsWith(BUILDER_REFLOG_ACTION))) return true;
  const own = new Set(input.ownCommits ?? []);
  const email = input.builderEmail.toLowerCase();
  const shared =
    input.branchLog !== undefined &&
    input.operatorEmail !== undefined &&
    input.operatorEmail.toLowerCase() === email;
  return input.moves.commits.some((c) => {
    const parents = c.parents ?? [];
    // The first parent is the branch's previous tip, which a synced task branch holds too.
    if (own.has(c.sha) || parents.slice(1).some((p) => own.has(p))) return true;
    return !shared && c.committerEmail.toLowerCase() === email && parents.length < 2;
  });
}
