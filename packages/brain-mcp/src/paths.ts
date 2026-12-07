import { BRAIN_PATH_PATTERN } from "@apptoria/core";

/**
 * Why a path is not a brain entry path, or undefined when it is one: `brain/<name>.md` with
 * forward slashes on every platform, no `.` or `..` segment, and no empty segment.
 */
export function brainPathProblem(path: string): string | undefined {
  if (!BRAIN_PATH_PATTERN.test(path)) {
    return `${JSON.stringify(path)} is not a brain path: use brain/<name>.md with forward slashes`;
  }
  const segments = path.split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return `${JSON.stringify(path)} is not a brain path: no empty, "." or ".." segments`;
  }
  return undefined;
}
