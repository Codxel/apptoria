import { isDependencyFile, isTestPath } from "./risk-rules.js";
import { sensitiveAreasOfFiles } from "./sensitive-paths.js";

/**
 * Which reviewers a later review round needs (milestone 8 item 17): from round 2, `code` and
 * `security` rerun only when a file of their scope changed since their last review. Pure path
 * rules; the orchestrator's `planReviewers` applies them.
 */

const norm = (path: string) => path.replaceAll("\\", "/");

const DOC_EXTENSIONS = /\.(md|mdx|markdown|txt|rst|adoc)$/i;
const DOC_FOLDER = /(^|\/)docs?\//i;
const DOC_NAMES = /(^|\/)(license|licence|changelog|authors|notice)(\.[a-z]+)?$/i;

/** Documentation: Markdown and plain text files, files under `docs/`, license and changelog. */
export function isDocPath(path: string): boolean {
  const p = norm(path);
  return DOC_EXTENSIONS.test(p) || DOC_FOLDER.test(p) || DOC_NAMES.test(p);
}

/** Server and API route files: what serves requests (the M4 folders plus server code). */
const SERVER_PATTERNS: RegExp[] = [
  /(^|\/)(api|routes?|controllers?|handlers?|endpoints?|graphql|trpc|rpc|webhooks?)\//i,
  /(^|\/)(server|backend)\//i,
  /(^|\/)route\.(ts|js|tsx|jsx|mjs|cjs)$/i,
  /(^|\/)middleware\.(ts|js|mjs|cjs)$/i,
  /\.server\.(ts|js|tsx|jsx|mjs|cjs)$/i,
  /(^|\/)server\.(ts|js|mjs|cjs|py|go|rb)$/i,
  /(^|\/)actions?\.(ts|js)$/i,
];

export function isServerPath(path: string): boolean {
  const p = norm(path);
  return SERVER_PATTERNS.some((r) => r.test(p));
}

/** Configuration and environment handling. */
const CONFIG_PATTERNS: RegExp[] = [
  /(^|\/)\.env(\.[^/]*)?$/i,
  /(^|\/)env\.(ts|js|mjs|cjs)$/i,
  /(^|\/)(config|configs|settings)\//i,
  /(^|\/)[^/]*\.config\.(ts|js|mjs|cjs|json)$/i,
  /(^|\/)(settings|config)\.(ts|js|mjs|cjs|json|ya?ml|toml|py)$/i,
  /(^|\/)(dockerfile|docker-compose[^/]*\.ya?ml|compose\.ya?ml)$/i,
  /(^|\/)\.github\/workflows\//i,
  /(^|\/)brain\/factory\.json$/i,
];

export function isConfigPath(path: string): boolean {
  const p = norm(path);
  return CONFIG_PATTERNS.some((r) => r.test(p));
}

/**
 * Whether the security reviewer must look again: a file changed that matches a sensitive path
 * pattern, a manifest or lock file, a server or API route file, or config or env handling.
 * A change limited to UI components, styles, copy, tests, or docs carries the review forward.
 */
export function securityScopeChanged(changed: readonly string[]): boolean {
  const files = changed.map(norm).filter((p) => !isTestPath(p) && !isDocPath(p));
  if (sensitiveAreasOfFiles(files).size > 0) return true;
  return files.some((p) => isDependencyFile(p) || isServerPath(p) || isConfigPath(p));
}

/** Whether the code reviewer must look again: any changed file that is not a test or a doc. */
export function codeScopeChanged(changed: readonly string[]): boolean {
  return changed.some((p) => !isTestPath(p) && !isDocPath(p));
}
