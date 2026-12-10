import { z } from "zod";
import { CommitAuthorSchema } from "./commit-author.js";
import { SharedFileRuleNameSchema } from "./shared-files.js";
import { STACK_ID_PATTERN } from "./stack.js";

/**
 * Optional `brain/factory.json` in a product repo. The Operator controls it; the builder cannot
 * write under `brain/`.
 */
export const ProjectVerifyConfigSchema = z.strictObject({
  /**
   * The stack profile of the product (`apptoria new --stack`). Picks the default shared files
   * (milestone 7 design 3.6).
   */
  stack: z.string().regex(STACK_ID_PATTERN).optional(),
  /**
   * File turns and syncing (milestone 7 design 3.6). Read at the default branch tip when it is
   * used (the turn check, the sync).
   */
  files: z
    .strictObject({
      /** Added to the profile's defaults; an entry for a default path replaces its rule. */
      shared: z
        .array(
          z.strictObject({
            /** Exact path from the repository root. */
            path: z.string().min(1).max(200),
            rule: SharedFileRuleNameSchema,
          }),
        )
        .max(20)
        .optional(),
      /** `false` drops the profile's defaults, so only `shared` applies. */
      sharedDefaults: z.boolean().optional(),
      /** `false`: tasks of this product never wait for a turn. */
      turns: z.boolean().optional(),
      /** `false`: a moved default branch waits for the Operator, as before milestone 7. */
      sync: z.boolean().optional(),
      /** Replaces the command that regenerates the lockfile (design 7.3). */
      regenerate: z.string().min(1).optional(),
    })
    .optional(),
  verify: z
    .strictObject({
      install: z.string().min(1).optional(),
      lint: z.string().min(1).optional(),
      types: z.string().min(1).optional(),
      test: z.string().min(1).optional(),
    })
    .optional(),
  commands: z.strictObject({ allow: z.array(z.string().min(1)).optional() }).optional(),
  /** How to start the product UI for screenshots. Read at the base commit, like `verify`. */
  ui: z
    .strictObject({
      enabled: z.boolean().optional(),
      /** For example "npm run dev". */
      start: z.string().min(1).optional(),
      url: z
        .string()
        .regex(/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/)
        .optional(),
      pages: z
        .array(
          z.strictObject({
            name: z.string().regex(/^[a-z0-9-]+$/),
            path: z.string().startsWith("/"),
          }),
        )
        .max(4)
        .optional(),
      readyTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
    })
    .optional(),
  /**
   * Risk settings of the product (milestone 4 design 3.5). Read at the task's base commit, so a
   * task cannot change the list that judges it.
   */
  risk: z
    .strictObject({
      /** Globs of paths that are always high risk, for example `src/pricing/**`. */
      critical: z.array(z.string().min(1)).max(50).optional(),
      /** `false` turns automatic merge off for this product. */
      autoMerge: z.boolean().optional(),
    })
    .optional(),
  /**
   * Preview settings of the product (milestone 6 design 3.6). `mode` and `n` are read at the
   * default branch tip when a task is created; the commands at the pinned commit when a preview
   * starts.
   */
  preview: z
    .strictObject({
      /** Default mode for tasks of this product. */
      mode: z
        .enum(["auto", "off", "per_milestone", "every_n_tasks", "daily", "on_demand"])
        .optional(),
      n: z.number().int().min(1).optional(),
      /** For example "npm run preview". */
      start: z.string().min(1).optional(),
      /** For example "npm run seed:preview". */
      seed: z.string().min(1).optional(),
      install: z.string().min(1).optional(),
      /** Page opened by --open, for example "/login". */
      path: z
        .string()
        .startsWith("/")
        .regex(/^\/[\w\-./]*$/)
        .optional(),
      readyTimeoutMs: z.number().int().min(1000).max(300_000).optional(),
      /** Copies of the APP_PREVIEW variables under these prefixes, for bundlers that only expose prefixed names. */
      publicEnvPrefixes: z
        .array(z.string().regex(/^[A-Z][A-Z0-9_]*_$/))
        .max(3)
        .optional(),
    })
    .refine((p) => p.mode !== "every_n_tasks" || p.n !== undefined, {
      message: "preview mode every_n_tasks needs n",
      path: ["n"],
    })
    .optional(),
  /**
   * The neutral author of this product's commits (milestone 8 item 25). Wins over the factory
   * config's `product.commitAuthor`. Read at the default branch tip.
   */
  commitAuthor: CommitAuthorSchema.optional(),
  /**
   * Learning settings of the product (milestone 5 design 3.6). Read at the default branch tip
   * when the learning step runs.
   */
  learning: z
    .strictObject({
      /** `false` turns the learning step off for this product. */
      enabled: z.boolean().optional(),
      /** `false` makes every brain change of this product wait for the Operator. */
      autoApply: z.boolean().optional(),
    })
    .optional(),
});
export type ProjectVerifyConfig = z.infer<typeof ProjectVerifyConfigSchema>;
