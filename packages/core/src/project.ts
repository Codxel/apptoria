import { z } from "zod";

/**
 * Optional `brain/factory.json` in a product repo. The Operator controls it; the builder cannot
 * write under `brain/`.
 */
export const ProjectVerifyConfigSchema = z.strictObject({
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
