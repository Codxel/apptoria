import { FINDING_PREFIX, type ReviewerKind, type ReviewerOutput } from "@apptoria/core";

/** True for a relative path with no `..` segment, in either slash style. */
function isSafeRelativePath(file: string): boolean {
  if (file.length === 0) return false;
  if (/^[\\/]/.test(file) || /^[A-Za-z]:/.test(file)) return false;
  return !file.split(/[\\/]+/).some((segment) => segment === "..");
}

/**
 * Semantic checks on a reviewer's output (design 3.4): ids unique and with the reviewer's
 * prefix, `file` a relative path without `..`, `screenshot` one of the files given.
 */
export function validateReview(
  output: ReviewerOutput,
  input: { kind: ReviewerKind; screenshotFiles: readonly string[] },
): string[] {
  const errors: string[] = [];
  const prefix = `${FINDING_PREFIX[input.kind]}-`;
  const seen = new Set<string>();
  const screenshots = new Set(input.screenshotFiles);
  for (const finding of output.findings) {
    if (seen.has(finding.id)) errors.push(`finding id ${finding.id} is used more than once`);
    seen.add(finding.id);
    if (!finding.id.startsWith(prefix)) {
      errors.push(`finding id ${finding.id} must use the prefix ${prefix} of this reviewer`);
    }
    if (finding.file !== undefined && !isSafeRelativePath(finding.file)) {
      errors.push(
        `finding ${finding.id} file ${finding.file} must be a path relative to the working directory without ..`,
      );
    }
    if (finding.screenshot !== undefined && !screenshots.has(finding.screenshot)) {
      errors.push(
        screenshots.size === 0
          ? `finding ${finding.id} cites screenshot ${finding.screenshot}, but no screenshots were given`
          : `finding ${finding.id} cites screenshot ${finding.screenshot}, which is not one of: ${[...screenshots].join(", ")}`,
      );
    }
  }
  return errors;
}
