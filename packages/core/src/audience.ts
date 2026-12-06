import { z } from "zod";

/**
 * Who an artifact is for. `internal` artifacts may carry source labels, brain paths, and
 * machine or model names; `client` artifacts never do. See brain/decisions/0009.
 */
export const AudienceSchema = z.enum(["internal", "client"]);
export type Audience = z.infer<typeof AudienceSchema>;
