import type { CiReport, ProjectHost, ReviewBundle } from "@apptoria/core";
import { isSecretPath } from "@apptoria/hooks";
import { paths } from "../handlers/paths.js";

/** Characters of diff put in a reviewer prompt in total (design 3.5). */
export const MAX_INLINE_DIFF = 150_000;
/** Characters of diff put in a reviewer prompt per file. */
export const MAX_FILE_DIFF = 30_000;
/** Characters of test output kept per unit in the bundle. */
export const MAX_TEST_TAIL = 2048;

const LOCKFILE_NAMES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "cargo.lock",
  "poetry.lock",
  "go.sum",
]);

export type HostDiff = Awaited<ReturnType<ProjectHost["diff"]>>;
type HostFile = HostDiff["files"][number];
type BundleFile = ReviewBundle["files"][number];

function baseName(path: string): string {
  const parts = path.split(/[\\/]/);
  return (parts.at(-1) ?? path).toLowerCase();
}

/** Lockfiles are listed by name only: large, generated, and reviewed through the manifest. */
export function isLockfile(path: string): boolean {
  const name = baseName(path);
  return LOCKFILE_NAMES.has(name) || name.startsWith("bun.lock");
}

/** Why a file's diff is kept out of the prompt, or undefined when it may be shown. */
export function withheldReason(file: Pick<HostFile, "path" | "binary">): string | undefined {
  if (isSecretPath(file.path)) return "secret-like path";
  if (file.binary) return "binary file";
  if (isLockfile(file.path)) return "lockfile";
  return undefined;
}

/**
 * Splits a unified patch into one chunk per file, in the order of `files`. `git diff` writes
 * the patch and `--name-status` from the same queue, so the order matches; when the counts
 * differ the chunk header is matched against the paths instead.
 */
export function splitPatch(patch: string, files: readonly Pick<HostFile, "path">[]): string[] {
  if (patch.length === 0) return files.map(() => "");
  const chunks = patch.split(/^(?=diff --git )/m).filter((c) => c.startsWith("diff --git "));
  if (chunks.length === files.length) return chunks;
  return files.map((file) => {
    const header = (c: string) => c.slice(0, c.indexOf("\n") === -1 ? c.length : c.indexOf("\n"));
    return (
      chunks.find((c) => {
        const h = header(c);
        return h.endsWith(` b/${file.path}`) || h.endsWith(` "b/${file.path}"`);
      }) ?? ""
    );
  });
}

/**
 * Keeps only the files of `keep` in a host diff, patch included (milestone 7 design 6.7 step 3).
 */
export function filterDiff(diff: HostDiff, keep: ReadonlySet<string>): HostDiff {
  const chunks = splitPatch(diff.patch, diff.files);
  const files: HostDiff["files"] = [];
  const patch: string[] = [];
  diff.files.forEach((file, i) => {
    if (!keep.has(file.path)) return;
    files.push(file);
    patch.push(chunks[i] ?? "");
  });
  return { files, patch: patch.join("") };
}

/**
 * Shapes the diff for the reviewers (design 3.5): which files are inline, truncated, or
 * withheld; the diff text for the prompt; and the patch for `diff.patch`, which holds every
 * file except secret-like paths.
 */
export function shapeDiff(diff: HostDiff): {
  files: BundleFile[];
  promptDiff: string;
  patch: string;
} {
  const chunks = splitPatch(diff.patch, diff.files);
  const files: BundleFile[] = [];
  const prompt: string[] = [];
  const patch: string[] = [];
  let used = 0;
  diff.files.forEach((file, i) => {
    const chunk = chunks[i] ?? "";
    if (!isSecretPath(file.path)) patch.push(chunk);
    const reason = withheldReason(file);
    let inPrompt: BundleFile["inPrompt"];
    if (reason !== undefined) {
      inPrompt = "withheld";
      prompt.push(`[diff of ${file.path} withheld from the prompt: ${reason}]\n`);
    } else {
      const room = Math.min(MAX_FILE_DIFF, MAX_INLINE_DIFF - used);
      if (chunk.length <= room) {
        inPrompt = "inline";
        prompt.push(chunk);
        used += chunk.length;
      } else {
        inPrompt = "truncated";
        const cut = Math.max(0, room);
        prompt.push(
          cut > 0
            ? `${chunk.slice(0, cut)}\n[diff of ${file.path} cut at ${cut} characters; open the file with Read for the rest]\n`
            : `[diff of ${file.path} left out: the prompt diff limit was reached; open the file with Read]\n`,
        );
        used += cut;
      }
    }
    files.push({
      path: file.path,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      binary: file.binary,
      inPrompt,
    });
  });
  return { files, promptDiff: prompt.join(""), patch: patch.join("") };
}

/** The bundle entry for the final CI report of one unit: check names and the test tail. */
export function bundleCi(report: CiReport): ReviewBundle["ci"][number] {
  const test = report.checks.find((c) => c.name === "test");
  const tail = test?.outputTail ?? "";
  return {
    unitId: report.incrementId,
    attempt: report.attempt,
    passed: report.passed,
    checks: report.checks.map((c) => ({
      name: c.name,
      status: c.status,
      ...(c.command !== undefined ? { command: c.command } : {}),
    })),
    testTail: tail.length > MAX_TEST_TAIL ? tail.slice(tail.length - MAX_TEST_TAIL) : tail,
  };
}

/**
 * Builds `04-review/round-N/input.json` from the host diff and the final CI reports. It has no
 * field that could carry builder output. `changedSinceLastReview` comes from the host (files
 * changed between the previous round's head and this one) and is empty in round 1.
 */
export function buildReviewBundle(input: {
  taskId: string;
  round: number;
  baseSha: string;
  headSha: string;
  branch: string;
  diff: HostDiff;
  ci: readonly CiReport[];
  changedSinceLastReview: readonly string[];
  ui: ReviewBundle["ui"];
  /** The scope of the round after an integration (milestone 7 design 6.7). */
  scope?: ReviewBundle["scope"];
}): { bundle: ReviewBundle; promptDiff: string; patch: string } {
  const shaped = shapeDiff(input.diff);
  const bundle: ReviewBundle = {
    schemaVersion: 1,
    taskId: input.taskId,
    round: input.round,
    baseSha: input.baseSha,
    headSha: input.headSha,
    branch: input.branch,
    files: shaped.files,
    changedSinceLastReview: input.round === 1 ? [] : [...input.changedSinceLastReview].sort(),
    ...(input.scope ? { scope: input.scope } : {}),
    diffPath: paths.reviewDiff(input.round),
    ci: input.ci.map(bundleCi),
    ui: input.ui,
  };
  return { bundle, promptDiff: shaped.promptDiff, patch: shaped.patch };
}
