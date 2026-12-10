/**
 * Secret path patterns (design section 7.3). Matching is case-insensitive and applies to every path
 * segment, so a secret file or directory anywhere in a path makes the whole path secret.
 */

const ALLOWED_ENV_FILES = new Set([".env.example", ".env.sample", ".env.template"]);
const SECRET_FILE_NAMES = new Set([
  ".env",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  "credentials",
]);
const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"];
const SECRET_PREFIXES = ["id_rsa", "id_dsa", "id_ecdsa", "id_ed25519"];
const SECRET_DIRS = new Set([".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker", ".claude"]);

/** Representative secret names, used to decide whether a glob segment could match a secret. */
const SECRET_SAMPLES = [
  ".env",
  ".env.local",
  ".env.production",
  "x.pem",
  "x.key",
  "x.p12",
  "x.pfx",
  "x.keystore",
  "x.jks",
  "id_rsa",
  "id_rsa.pub",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  ".npmrc",
  ".netrc",
  ".pypirc",
  ".git-credentials",
  "credentials",
  "credentials.json",
  "secrets.json",
  "secrets.yaml",
  "service-account.json",
  "service-account-prod.json",
  ...SECRET_DIRS,
];

const GLOB_CHARS = /[*?[\]{}]/;

/** Splits a path on both `/` and `\`, dropping empty segments. */
export function splitSegments(p: string): string[] {
  return p.split(/[\\/]+/).filter((s) => s.length > 0);
}

/**
 * Normalizes one segment the way Windows does before opening a file: an alternate data stream
 * suffix (`:stream`) and trailing dots or spaces are dropped. Applied on every platform because it
 * only ever makes matching stricter.
 */
function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/:.*$/, "")
    .replace(/[. ]+$/, "");
}

/** True when a single file or directory name matches a secret pattern. */
export function isSecretName(name: string): boolean {
  const lower = name.toLowerCase();
  if (ALLOWED_ENV_FILES.has(lower)) return false;
  const n = normalizeName(name);
  if (n.length === 0) return false;
  if (ALLOWED_ENV_FILES.has(n)) return false;
  if (SECRET_FILE_NAMES.has(n) || SECRET_DIRS.has(n)) return true;
  if (n.startsWith(".env.") || lower.startsWith(".env.")) return true;
  if (SECRET_EXTENSIONS.some((e) => n.endsWith(e))) return true;
  if (SECRET_PREFIXES.some((p) => n.startsWith(p))) return true;
  if (n.startsWith("credentials.") || n.startsWith("secrets.")) return true;
  if (n.startsWith("service-account") && n.endsWith(".json")) return true;
  return false;
}

function isGcloudConfig(segments: string[], index: number): boolean {
  return (
    segments[index]?.toLowerCase() === ".config" &&
    normalizeName(segments[index + 1] ?? "") === "gcloud"
  );
}

/** True when any segment of the path matches a secret pattern. */
export function isSecretPath(p: string): boolean {
  const segments = splitSegments(p);
  return segments.some((s, i) => isSecretName(s) || isGcloudConfig(segments, i));
}

/**
 * Converts one glob segment (`*`, `?`, `[...]`, `{a,b}`) to an anchored, case-insensitive regular
 * expression. Returns null when the segment cannot be converted.
 */
export function globSegmentToRegExp(segment: string): RegExp | null {
  let out = "";
  let braceDepth = 0;
  for (let i = 0; i < segment.length; i++) {
    const c = segment.charAt(i);
    if (c === "*") {
      out += ".*";
    } else if (c === "?") {
      out += ".";
    } else if (c === "[") {
      const end = segment.indexOf("]", i + 2);
      if (end === -1) {
        out += "\\[";
        continue;
      }
      let body = segment.slice(i + 1, end);
      if (body.startsWith("!")) body = `^${body.slice(1)}`;
      out += `[${body.replace(/\\/g, "\\\\")}]`;
      i = end;
    } else if (c === "{") {
      braceDepth++;
      out += "(?:";
    } else if (c === "}" && braceDepth > 0) {
      braceDepth--;
      out += ")";
    } else if (c === "," && braceDepth > 0) {
      out += "|";
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    }
  }
  if (braceDepth !== 0) return null;
  try {
    return new RegExp(`^${out}$`, "i");
  } catch {
    return null;
  }
}

/** True when the glob segment could match `name`, following the shell rule for leading dots. */
export function globSegmentMatches(segment: string, name: string): boolean {
  if (!GLOB_CHARS.test(segment)) return segment.toLowerCase() === name.toLowerCase();
  if (name.startsWith(".") && !segment.startsWith(".") && !segment.startsWith("{")) return false;
  const re = globSegmentToRegExp(segment);
  return re === null ? true : re.test(name);
}

/** The most patterns one brace list may expand to; a longer one is refused as unreadable. */
const MAX_BRACE_EXPANSIONS = 64;

/**
 * Expands brace lists that hold a path separator (`{README.md,src/app/*.tsx}`), so each
 * alternative is checked as a path of its own. A brace list inside one segment (`*.{ts,tsx}`) is
 * left for the segment check. Null when the braces are unbalanced or the list is too long.
 */
export function expandPathBraces(pattern: string): string[] | null {
  const out: string[] = [];
  const queue = [pattern];
  while (queue.length > 0) {
    const current = queue.pop() as string;
    let depth = 0;
    let start = -1;
    let found: { start: number; end: number } | undefined;
    for (let i = 0; i < current.length; i++) {
      const c = current.charAt(i);
      if (c === "{") {
        if (depth === 0) start = i;
        depth++;
      } else if (c === "}") {
        if (depth === 0) return null;
        depth--;
        if (depth === 0 && /[\\/]/.test(current.slice(start, i))) {
          found = { start, end: i };
          break;
        }
      }
    }
    if (depth !== 0) return null;
    if (!found) {
      out.push(current);
      if (out.length > MAX_BRACE_EXPANSIONS) return null;
      continue;
    }
    const body = current.slice(found.start + 1, found.end);
    const parts: string[] = [];
    let inner = 0;
    let from = 0;
    for (let i = 0; i < body.length; i++) {
      const c = body.charAt(i);
      if (c === "{") inner++;
      else if (c === "}") inner--;
      else if (c === "," && inner === 0) {
        parts.push(body.slice(from, i));
        from = i + 1;
      }
    }
    parts.push(body.slice(from));
    if (queue.length + out.length + parts.length > MAX_BRACE_EXPANSIONS) return null;
    for (const part of parts) {
      queue.push(current.slice(0, found.start) + part + current.slice(found.end + 1));
    }
  }
  return out;
}

/**
 * True when a glob pattern (or a plain path) could name a secret. A segment made only of `*` is
 * ignored so that ordinary patterns such as `**` and `src/*` stay usable; any other wildcard
 * segment is tested against representative secret names.
 */
export function isSecretGlob(pattern: string): boolean {
  const expanded = expandPathBraces(pattern);
  return expanded === null || expanded.some(isSecretGlobOne);
}

function isSecretGlobOne(pattern: string): boolean {
  const segments = splitSegments(pattern);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i] ?? "";
    if (!GLOB_CHARS.test(segment)) {
      if (isSecretName(segment) || isGcloudConfig(segments, i)) return true;
      continue;
    }
    if (/^\*+$/.test(segment)) continue;
    const re = globSegmentToRegExp(segment);
    if (re === null) return true;
    if (SECRET_SAMPLES.some((sample) => re.test(sample))) return true;
  }
  return false;
}

/**
 * Ordinary file names of the kinds secret files also have. A search pattern whose wildcard
 * segment matches one of these is a general search (`*.json`, `*.{ts,json}`), not one aimed at a
 * secret (milestone 8 item 33). `.env.example` is left out on purpose: `.env*` stays refused.
 */
const ORDINARY_SAMPLES = [
  "package.json",
  "tsconfig.json",
  "index.ts",
  "index.js",
  "app.tsx",
  "index.html",
  "styles.css",
  "README.md",
  "config.yaml",
  "data.yml",
  "notes.txt",
  ".gitignore",
];

/**
 * True when the pattern of a file-name search (the Glob tool's `pattern`) is aimed at secret
 * files (rule G2, milestone 8 item 33). A literal secret name still counts, and so does a
 * wildcard segment that matches a secret name and no ordinary file name (`*.pem`, `.env*`,
 * `id_*`). A wildcard segment that also matches ordinary files (`*.json`, `*.{ts,json}`) is a
 * general search and is allowed; reading a secret file it lists is still refused by Read.
 */
export function isSecretSearchGlob(pattern: string): boolean {
  const expanded = expandPathBraces(pattern);
  return expanded === null || expanded.some(isSecretSearchGlobOne);
}

function isSecretSearchGlobOne(pattern: string): boolean {
  const segments = splitSegments(pattern);
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i] ?? "";
    if (!GLOB_CHARS.test(segment)) {
      if (isSecretName(segment) || isGcloudConfig(segments, i)) return true;
      continue;
    }
    if (/^\*+$/.test(segment)) continue;
    const re = globSegmentToRegExp(segment);
    if (re === null) return true;
    if (!SECRET_SAMPLES.some((sample) => re.test(sample))) continue;
    if (!ORDINARY_SAMPLES.some((sample) => re.test(sample))) return true;
  }
  return false;
}

/** True when the string contains glob characters. */
export function hasGlobChars(text: string): boolean {
  return GLOB_CHARS.test(text);
}
