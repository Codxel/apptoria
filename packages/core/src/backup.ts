import { z } from "zod";

/**
 * One line of `files.jsonl` in a backup folder: a file of the backup, its size, and its SHA-256
 * (milestone 3 design 9). Paths are relative to the backup folder, with `/` separators. Every
 * file of the backup is listed except `manifest.json` and `files.jsonl` themselves.
 */
export const BackupFileEntrySchema = z.strictObject({
  path: z.string().min(1),
  bytes: z.number().int().min(0),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
export type BackupFileEntry = z.infer<typeof BackupFileEntrySchema>;

/** What happened to one registered product in a backup. */
export const BackupProjectSchema = z.strictObject({
  projectId: z.string(),
  /** Where the product lived when the backup was taken. */
  location: z.string(),
  /**
   * `bundled`: `projects/<projectId>.bundle` holds every branch and tag. `missing`: the folder is
   * gone. `empty`: the repository has no commits. `failed`: git failed (see `error`).
   */
  status: z.enum(["bundled", "missing", "failed", "empty"]),
  file: z.string().optional(),
  bytes: z.number().int().min(0).optional(),
  sha256: z.string().optional(),
  refs: z.number().int().min(0).optional(),
  defaultBranch: z.string().optional(),
  headSha: z.string().optional(),
  /** The product had uncommitted changes, which a bundle does not hold. */
  dirty: z.boolean().optional(),
  error: z.string().optional(),
});
export type BackupProject = z.infer<typeof BackupProjectSchema>;

/** `manifest.json` of a backup folder `<home>/backups/<id>/` (design 9). */
export const BackupManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  /** The folder name: UTC time `YYYYMMDD-HHMMSSZ`, with `-2`, `-3` if taken twice in a second. */
  id: z.string().regex(/^\d{8}-\d{6}Z(-\d+)?$/),
  tenantId: z.string(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime(),
  build: z.string(),
  trigger: z.enum(["manual", "daily"]),
  status: z.enum(["complete", "partial"]),
  database: z.strictObject({
    file: z.literal("factory.db"),
    bytes: z.number().int().min(0),
    sha256: z.string(),
    schemaVersion: z.number().int().min(0),
    integrity: z.string(),
  }),
  runs: z.strictObject({
    files: z.number().int().min(0),
    bytes: z.number().int().min(0),
    /** SHA-256 of the `runs/` lines of `files.jsonl`, in order. */
    sha256: z.string(),
  }),
  /**
   * `learned/`: factory-scope entries the factory learned (milestone 5 design 7.6). Absent in
   * older backups and when the folder does not exist.
   */
  learned: z
    .strictObject({
      files: z.number().int().min(0),
      bytes: z.number().int().min(0),
      /** SHA-256 of the `learned/` lines of `files.jsonl`, in order. */
      sha256: z.string(),
    })
    .optional(),
  projects: z.array(BackupProjectSchema),
  /** Tasks with a live lease: their run folders were copied as they were at that moment. */
  liveTasks: z.array(z.string()),
  /** What a backup never holds, on purpose. */
  excluded: z.array(z.string()),
  /** Why the backup is partial, one line each. */
  problems: z.array(z.string()),
});
export type BackupManifest = z.infer<typeof BackupManifestSchema>;

/** Folder name of a finished backup. */
export const BACKUP_ID = /^\d{8}-\d{6}Z(-\d+)?$/;
