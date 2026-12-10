import { z } from "zod";

const builderShape = {
  status: z.enum(["completed", "needs_clarification", "failed"]),
  summary: z.string().min(1),
  testsAdded: z.array(z.string()),
  criteriaCovered: z.array(
    z.strictObject({
      criterionId: z.string().regex(/^AC\d+$/),
      tests: z.array(z.string()).min(1),
    }),
  ),
  scopeQuestions: z.array(z.string()),
  notes: z.string().optional(),
  /** Fix units only: what was done for each review finding. */
  findingsAddressed: z
    .array(z.strictObject({ findingId: z.string(), how: z.string().min(1) }))
    .optional(),
};

/** What the builder returns (wire schema). */
export const BuilderOutputSchema = z.strictObject(builderShape);
export type BuilderOutput = z.infer<typeof BuilderOutputSchema>;

/** `02-build/<Ik>-a<n>/build-report.json`. Commits and files come from git, never from the model. */
export const BuildReportSchema = z.strictObject({
  ...builderShape,
  schemaVersion: z.literal(1),
  taskId: z.string(),
  incrementId: z.string(),
  attempt: z.number().int().min(1),
  branch: z.string(),
  baseSha: z.string(),
  headShaBefore: z.string(),
  headShaAfter: z.string(),
  commits: z.array(z.strictObject({ sha: z.string(), subject: z.string() })),
  filesChanged: z.array(z.string()),
});
export type BuildReport = z.infer<typeof BuildReportSchema>;

/** `traces` (milestone 8 item 26): task ids and the factory name in the added lines. */
export const CiCheckNameSchema = z.enum(["commit", "traces", "install", "lint", "types", "test"]);
export type CiCheckName = z.infer<typeof CiCheckNameSchema>;

export const CiCheckSchema = z.strictObject({
  name: CiCheckNameSchema,
  status: z.enum(["passed", "failed", "skipped"]),
  command: z.string().optional(),
  exitCode: z.number().int().nullable().optional(),
  durationMs: z.number().int().min(0),
  /** Last 8 KB of output. */
  outputTail: z.string().max(8192),
  reason: z.string().optional(),
});
export type CiCheck = z.infer<typeof CiCheckSchema>;

/** `03-verify/<Ik>-a<n>/ci-report.json`. */
export const CiReportSchema = z
  .strictObject({
    schemaVersion: z.literal(1),
    taskId: z.string(),
    incrementId: z.string(),
    attempt: z.number().int().min(1),
    headSha: z.string(),
    commandsResolvedFrom: z.enum(["brain", "base", "head", "default", "none"]),
    checks: z.array(CiCheckSchema),
    passed: z.boolean(),
    /**
     * A fix unit with no new commit that passed because every requested change was accepted by
     * the Operator or settled by an Operator decision (milestone 8 design item 5).
     */
    noChange: z.boolean().optional(),
    noChangeReason: z.string().optional(),
  })
  .refine((r) => r.passed === !r.checks.some((c) => c.status === "failed"), {
    message: "passed must be true exactly when no check failed",
    path: ["passed"],
  });
export type CiReport = z.infer<typeof CiReportSchema>;
