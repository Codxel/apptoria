import { z } from "zod";
import { CiCheckNameSchema } from "./build.js";

/**
 * `04-review/round-N/input.json`: what every reviewer of one round is given. It has no field
 * that could carry builder output (no build report summary, transcript path, or builder notes).
 * The spec is passed separately from `01-spec/spec.json`.
 */
export const ReviewBundleSchema = z.strictObject({
  schemaVersion: z.literal(1),
  taskId: z.string(),
  round: z.number().int().min(1),
  baseSha: z.string(),
  headSha: z.string(),
  branch: z.string(),
  files: z.array(
    z.strictObject({
      path: z.string(),
      status: z.enum(["added", "modified", "deleted", "renamed"]),
      additions: z.number().int().min(0),
      deletions: z.number().int().min(0),
      binary: z.boolean(),
      /** inline: in the prompt. truncated: cut at the per-file cap. withheld: secret-like, binary, or lockfile. */
      inPrompt: z.enum(["inline", "truncated", "withheld"]),
    }),
  ),
  /** Empty in round 1. */
  changedSinceLastReview: z.array(z.string()),
  /**
   * Set for the round after an integration (milestone 7 design 6.7): the bundle holds only the
   * files that changed since the reviewed head.
   */
  scope: z
    .strictObject({
      kind: z.literal("since_reviewed"),
      reviewedHeadSha: z.string(),
      reviewedRound: z.number().int().min(1),
      defaultSha: z.string(),
      /** Files of the change that the reviewers are not asked to read again. */
      unchangedFiles: z.number().int().min(0),
    })
    .optional(),
  /** "04-review/round-N/diff.patch". */
  diffPath: z.string(),
  /** The final CI report of every unit. */
  ci: z.array(
    z.strictObject({
      unitId: z.string(),
      attempt: z.number().int(),
      passed: z.boolean(),
      checks: z.array(
        z.strictObject({
          name: CiCheckNameSchema,
          status: z.enum(["passed", "failed", "skipped"]),
          command: z.string().optional(),
        }),
      ),
      testTail: z.string().max(2048),
    }),
  ),
  ui: z.strictObject({
    hasUi: z.boolean(),
    reason: z.string(),
    screenshots: z.enum(["captured", "skipped", "not_applicable"]),
    screenshotsReason: z.string().optional(),
  }),
});
export type ReviewBundle = z.infer<typeof ReviewBundleSchema>;

export const ScreenshotSkipCodeSchema = z.enum([
  "not_configured",
  "no_driver",
  "no_browser",
  "start_failed",
  "not_ready",
  "error",
]);
export type ScreenshotSkipCode = z.infer<typeof ScreenshotSkipCodeSchema>;

/** `04-review/round-N/screenshots/capture.json`. */
export const ScreenshotRecordSchema = z.strictObject({
  schemaVersion: z.literal(1),
  status: z.enum(["captured", "skipped"]),
  reason: z.string().optional(),
  code: ScreenshotSkipCodeSchema.optional(),
  shots: z.array(
    z.strictObject({
      file: z.string(),
      page: z.string(),
      viewport: z.enum(["desktop", "mobile"]),
      url: z.string(),
      bytes: z.number().int(),
      sha256: z.string(),
    }),
  ),
  problems: z.array(z.string()),
  /** The head the screenshots show (milestone 8 design item 1). Absent in older records. */
  headSha: z.string().optional(),
  /** The pages the capture used, in order; a record is reused only for the same list. */
  targets: z
    .array(
      z.strictObject({
        name: z.string(),
        path: z.string(),
        viewports: z.array(z.enum(["desktop", "mobile"])),
      }),
    )
    .optional(),
  /** Pages that did not load (non-2xx, timeout), each with its reason. */
  missed: z
    .array(
      z.strictObject({
        page: z.string(),
        viewport: z.enum(["desktop", "mobile"]),
        url: z.string(),
        reason: z.string(),
      }),
    )
    .default([]),
  /** The base URL the pages were opened at (a free port, design item 7). */
  baseUrl: z.string().optional(),
  /** Remarks about the capture, for example that the start command ignored `PORT`. */
  notes: z.array(z.string()).default([]),
});
export type ScreenshotRecord = z.infer<typeof ScreenshotRecordSchema>;
