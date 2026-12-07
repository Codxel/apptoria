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
});
export type ProjectVerifyConfig = z.infer<typeof ProjectVerifyConfigSchema>;
