import { createHash } from "node:crypto";

/** Stable version of a prompt template: the first 12 hex characters of its sha256. */
export function promptVersion(template: string): string {
  return createHash("sha256").update(template, "utf8").digest("hex").slice(0, 12);
}
