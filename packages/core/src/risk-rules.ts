import { matchGlob } from "./glob.js";
import { maxRisk, type RiskLevel, type RiskRuleHit } from "./risk.js";
import { SENSITIVE_PATH_PATTERNS, type SensitiveArea } from "./sensitive-paths.js";

/** Raised whenever a rule changes, so a recorded `risk.json` names the table that judged it. */
export const RISK_RULES_VERSION = 2;

export type RiskRulesInput = {
  files: {
    path: string;
    status: "added" | "modified" | "deleted" | "renamed";
    additions: number;
    deletions: number;
    binary: boolean;
  }[];
  /** Added lines per file, from the patch (machines/risk/patch.ts splitPatch). Missing means unknown. */
  addedLines: Record<string, string[]>;
  /** package.json files in the diff, before and after. undefined text means the file did not exist. */
  manifests: { path: string; before?: string; after?: string }[];
  /** From the spec. */
  sensitiveAreas: SensitiveArea[];
  /** From the approving verdict. */
  waivedFindings: number;
  /** brain/factory.json risk.critical at the base commit. */
  criticalGlobs: string[];
  thresholds: { mediumLines: number; mediumFiles: number };
};

export type RiskRulesResult = { level: RiskLevel; reasons: string[]; hits: RiskRuleHit[] };

type PathRule = { rule: string; level: RiskLevel; reason: string; patterns: RegExp[] };

/** Path rules H1 to H5 and M4 (milestone 4 design 5.1 and 5.2). Case-insensitive. */
const PATH_RULES: PathRule[] = [
  {
    rule: "H1",
    level: "high",
    reason: "The change touches migrations or the data schema.",
    patterns: [
      ...SENSITIVE_PATH_PATTERNS.data_model,
      /(^|\/)(migrate|alembic|flyway|liquibase)\//i,
      /\.(sql|prisma)$/i,
      /(^|\/)(knexfile|drizzle\.config|ormconfig|typeorm\.config)\.[a-z]+$/i,
      /(^|\/)(schema\.rb|structure\.sql|models\.py)$/i,
      /(^|\/)(db|database)\/.*schema/i,
    ],
  },
  {
    rule: "H2",
    level: "high",
    reason: "The change touches authentication, authorization, or sessions.",
    patterns: [
      ...SENSITIVE_PATH_PATTERNS.auth,
      /signin|sign-in|signup|sign-up|signout|sign-out|logout|log-out|credential|permission|rbac|saml|oidc|totp|apikey|api-key/i,
      /(^|[/._-])(acl|sso|mfa|2fa|roles?|guards?)([/._-]|$)/i,
      /(^|\/)middleware\.[a-z]+$/i,
    ],
  },
  {
    rule: "H3",
    level: "high",
    reason: "The change touches payments or invoicing.",
    patterns: [
      ...SENSITIVE_PATH_PATTERNS.payments,
      /paypal|braintree|adyen|mercadopago|wompi|payu|subscription|refund|payout|factura|cobro/i,
      /(^|[/._-])pagos?([/._-]|$)/i,
    ],
  },
  {
    rule: "H4",
    level: "high",
    reason: "The change touches infrastructure, CI/CD, environment, hooks, or registries.",
    patterns: [
      /(^|\/)\.github\//i,
      /(^|\/)\.gitlab-ci\.yml$/i,
      /(^|\/)\.circleci\//i,
      /(^|\/)Dockerfile[^/]*$/i,
      /(^|\/)(docker-)?compose[^/]*\.ya?ml$/i,
      /\.tf(vars)?$/i,
      /(^|\/)(infra|infrastructure|deploy|deployment|k8s|kubernetes|helm|terraform|ansible)\//i,
      /(^|\/)(vercel\.json|netlify\.toml|fly\.toml|render\.yaml|railway\.(json|toml)|wrangler\.toml|Procfile|app\.yaml)$/i,
      /(^|\/)nginx[^/]*\.conf$/i,
      /(^|\/)\.env[^/]*$/i,
      /(^|\/)(\.husky|\.githooks)\//i,
      /(^|\/)\.(npmrc|yarnrc|yarnrc\.yml|pnpmfile\.cjs|gitmodules|gitattributes)$/i,
    ],
  },
  {
    rule: "H5",
    level: "high",
    reason: "The change touches the product's decisions or factory settings.",
    patterns: [/^brain\/decisions\//i, /^brain\/security\.md$/i, /^brain\/factory\.json$/i],
  },
  {
    rule: "M4",
    level: "medium",
    reason: "The change touches a public API.",
    patterns: [
      /(^|\/)(api|routes?|controllers?|handlers?|endpoints?|graphql|trpc|rpc|webhooks?)\//i,
      /(^|\/)route\.(ts|js|tsx|jsx|mjs)$/i,
      /(^|\/)(openapi|swagger)[^/]*\.(json|ya?ml)$/i,
      /\.(proto|graphql|gql)$/i,
    ],
  },
];

const LOCK_FILES = new Set([
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
  "bun.lock",
  "cargo.lock",
  "poetry.lock",
  "pipfile.lock",
  "go.sum",
  "gemfile.lock",
  "composer.lock",
]);

/** Dependency manifests other than package.json: any change is M3. */
const DEPENDENCY_MANIFESTS: RegExp[] = [
  /^requirements[^/]*\.txt$/i,
  /^pyproject\.toml$/i,
  /^pipfile$/i,
  /^go\.mod$/i,
  /^cargo\.toml$/i,
  /^gemfile$/i,
  /^composer\.json$/i,
  /^pom\.xml$/i,
  /^build\.gradle[^/]*$/i,
];

/** package.json keys whose change is a dependency change (M3). */
const DEPENDENCY_KEYS = [
  "dependencies",
  "devDependencies",
  "peerDependencies",
  "optionalDependencies",
  "overrides",
  "resolutions",
  "pnpm",
  "packageManager",
  "engines",
];

const CODE_EXTENSIONS = new Set(
  "ts tsx js jsx mjs cjs py rb go rs java kt php cs swift sql vue svelte astro".split(" "),
);

const TEST_PATH = [/\.(test|spec)\.[a-z]+$/i, /(^|\/)(__tests__|tests?|e2e|__snapshots__)\//i];
const LOCALE_DIR = /(^|\/)(locales?|i18n|l10n|langs?|languages|messages|translations)\//i;
const UI_SCRIPT_DIR = /(^|\/)(components?|ui|styles?|themes?|icons|assets|public|static)\//i;
const DOC_EXTENSIONS = new Set(["md", "mdx", "txt"]);
const LOCALE_EXTENSIONS = new Set(["json", "yaml", "yml", "po"]);
const STYLE_EXTENSIONS = new Set(["css", "scss", "sass", "less", "styl", "pcss"]);
const MARKUP_EXTENSIONS = new Set(["tsx", "jsx", "vue", "svelte", "astro", "html", "htm"]);
const UI_SCRIPT_EXTENSIONS = new Set(["ts", "js", "mjs"]);
const ASSET_EXTENSIONS = new Set(
  "png jpg jpeg gif webp avif ico svg woff woff2 ttf otf".split(" "),
);

/** Content markers in added lines of low-eligible text files (M6). */
const CONTENT_MARKERS: RegExp[] = [
  /["']use server["']/i,
  /process\.env|import\.meta\.env/i,
  /\b(select\s.+\sfrom|insert\s+into|update\s.+\sset|delete\s+from|drop\s+table|alter\s+table)\b/i,
  /dangerouslySetInnerHTML|v-html|\{@html/i,
  /\beval\s*\(|new\s+Function\s*\(/i,
  /child_process|from\s+["'](node:)?fs["']|require\(["'](node:)?fs["']\)/i,
  /\bfetch\s*\(|XMLHttpRequest|\baxios\b/i,
  /document\.cookie|localStorage|sessionStorage/i,
  /<script\b/i,
];

const MAX_FILES_PER_HIT = 10;

/** Hits are reported in this order, whatever the order of the files. */
const RULE_ORDER = "F1 F2 H1 H2 H3 H4 H5 H6 H7 H8 S1 M1 M2 M3 M4 M5 M6 M7".split(" ");

function normalize(path: string): string {
  return path.replaceAll("\\", "/");
}

function baseName(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1);
}

function extension(path: string): string {
  const name = baseName(path);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** A test file by its path (`*.test.*`, `*.spec.*`, or under a test folder). */
export function isTestPath(path: string): boolean {
  return TEST_PATH.some((p) => p.test(normalize(path)));
}

function isLockFile(path: string): boolean {
  return LOCK_FILES.has(baseName(path).toLowerCase());
}

function isPackageJson(path: string): boolean {
  return baseName(path).toLowerCase() === "package.json";
}

/** The file type is on the low-eligible list (5.3); path rules are checked separately. */
function isLowEligibleType(
  path: string,
  status: RiskRulesInput["files"][number]["status"],
): boolean {
  const ext = extension(path);
  if (DOC_EXTENSIONS.has(ext)) return true;
  if (LOCALE_EXTENSIONS.has(ext) && LOCALE_DIR.test(path)) return true;
  if (STYLE_EXTENSIONS.has(ext)) return true;
  if (MARKUP_EXTENSIONS.has(ext)) return true;
  if (UI_SCRIPT_EXTENSIONS.has(ext) && UI_SCRIPT_DIR.test(path)) return true;
  if (ASSET_EXTENSIONS.has(ext)) return true;
  return status !== "deleted" && isTestPath(path);
}

type Parsed = { ok: true; value: Record<string, unknown> | undefined } | { ok: false };

function parseManifest(text: string | undefined): Parsed {
  if (text === undefined) return { ok: true, value: undefined };
  try {
    const value: unknown = JSON.parse(text);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return { ok: false };
    return { ok: true, value: value as Record<string, unknown> };
  } catch {
    return { ok: false };
  }
}

/** JSON with sorted object keys, so key order alone is not a change. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function sameKey(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  key: string,
): boolean {
  return canonical(before?.[key]) === canonical(after?.[key]);
}

/**
 * Changed lines (additions plus deletions) of the text files that are neither lock files nor test
 * files: the count M1 compares with its threshold and bounded medium auto merge with its fixed
 * limit (milestone 8 items 9 and 13).
 */
export function changedLinesOutsideTests(files: RiskRulesInput["files"]): number {
  return files
    .filter((f) => !f.binary && !isLockFile(f.path) && !isTestPath(f.path))
    .reduce((sum, f) => sum + f.additions + f.deletions, 0);
}

/**
 * The risk rules of milestone 4 design section 5. Pure, no I/O, deterministic. Every rule that
 * matches adds one hit; the level is the highest hit, `low` with no hit. Rules only raise. The
 * caller guards against exceptions with `assessRiskByRulesSafe`.
 */
export function assessRiskByRules(input: RiskRulesInput): RiskRulesResult {
  const hitFiles = new Map<string, string[]>();
  const order: { rule: string; level: RiskLevel; reason: string }[] = [];
  const add = (rule: string, level: RiskLevel, reason: string, file?: string) => {
    let files = hitFiles.get(rule);
    if (!files) {
      files = [];
      hitFiles.set(rule, files);
      order.push({ rule, level, reason });
    }
    if (file !== undefined && !files.includes(file)) files.push(file);
  };

  const files = input.files.map((f) => ({ ...f, path: normalize(f.path) }));
  /** Files some path or content rule claimed; they are never low-eligible and never M5. */
  const claimed = new Set<string>();
  const claim = (rule: string, level: RiskLevel, reason: string, path: string) => {
    claimed.add(path);
    add(rule, level, reason, path);
  };

  if (files.length === 0) add("F1", "high", "The change has no files; nothing can be judged.");

  for (const file of files) {
    const { path } = file;
    for (const rule of PATH_RULES) {
      if (rule.patterns.some((p) => p.test(path))) claim(rule.rule, rule.level, rule.reason, path);
    }
    if (file.status === "deleted" && (CODE_EXTENSIONS.has(extension(path)) || isTestPath(path))) {
      claim("H6", "high", "The change deletes a code or test file.", path);
    }
    if (input.criticalGlobs.some((glob) => matchGlob(path, glob))) {
      claim("H7", "high", "The change touches a path the product lists as critical.", path);
    }
    const name = baseName(path);
    if (isLockFile(path) || DEPENDENCY_MANIFESTS.some((p) => p.test(name))) {
      claim("M3", "medium", "The change touches dependencies.", path);
    }
  }

  // package.json: scripts (H8) and dependency keys (M3). A changed package.json with no
  // manifest text is treated as unparsable: unknown fails closed.
  const manifests = new Map(input.manifests.map((m) => [normalize(m.path), m]));
  for (const file of files) {
    if (!isPackageJson(file.path)) continue;
    const manifest = manifests.get(file.path);
    const before = parseManifest(manifest?.before);
    const after = parseManifest(manifest?.after);
    if (!manifest || !before.ok || !after.ok) {
      claim("H8", "high", "A package.json in the change cannot be read.", file.path);
      continue;
    }
    // Milestone 8 item 10: a manifest the change creates has no scripts to edit. M3 below still
    // fires for its dependencies, so a new project stays at least medium.
    const created = file.status === "added" && manifest.before === undefined;
    if (!created && !sameKey(before.value, after.value, "scripts")) {
      claim("H8", "high", "The change edits package.json scripts.", file.path);
    }
    if (DEPENDENCY_KEYS.some((key) => !sameKey(before.value, after.value, key))) {
      claim("M3", "medium", "The change touches dependencies.", file.path);
    }
  }

  if (input.sensitiveAreas.length > 0) {
    add("S1", "high", "The spec declares a sensitive area.");
  }

  // Milestone 8 item 9: test files do not count toward the size rule.
  const changedLines = changedLinesOutsideTests(files);
  if (changedLines > input.thresholds.mediumLines) {
    add(
      "M1",
      "medium",
      `The change has more than ${input.thresholds.mediumLines} changed lines outside tests.`,
    );
  }
  if (files.length > input.thresholds.mediumFiles) {
    add("M2", "medium", `The change has more than ${input.thresholds.mediumFiles} files.`);
  }

  const addedLines = new Map(
    Object.entries(input.addedLines).map(([path, lines]) => [normalize(path), lines]),
  );
  for (const file of files) {
    if (claimed.has(file.path)) continue;
    if (!isLowEligibleType(file.path, file.status)) {
      add(
        "M5",
        "medium",
        "The change touches a file outside copy, styles, UI, assets, and tests.",
        file.path,
      );
      continue;
    }
    // Milestone 8 item 9: a test file may reach data or the network; M6 is for product files.
    if (file.binary || isTestPath(file.path)) continue;
    const lines = addedLines.get(file.path) ?? [];
    if (lines.some((line) => CONTENT_MARKERS.some((m) => m.test(line)))) {
      add(
        "M6",
        "medium",
        "A UI, copy, or test file gains code that reaches data, the network, or the server.",
        file.path,
      );
    }
  }

  if (input.waivedFindings > 0) {
    add("M7", "medium", "The approval waived at least one review finding.");
  }

  const positions = new Map(files.map((f, i) => [f.path, i]));
  const position = (path: string) => positions.get(path) ?? 0;
  const rank = (rule: string) => RULE_ORDER.indexOf(rule);
  order.sort((a, b) => rank(a.rule) - rank(b.rule));
  const hits: RiskRuleHit[] = order.map((h) => ({
    rule: h.rule,
    level: h.level,
    reason: h.reason,
    files: (hitFiles.get(h.rule) ?? [])
      .sort((a, b) => position(a) - position(b))
      .slice(0, MAX_FILES_PER_HIT),
  }));
  return resultOf(hits);
}

function resultOf(hits: RiskRuleHit[]): RiskRulesResult {
  return {
    level: hits.length === 0 ? "low" : maxRisk(...hits.map((h) => h.level)),
    reasons: hits.map((h) => h.reason),
    hits,
  };
}

/** The caller's guard: any exception inside the rules becomes one hit `F2`, `high`. */
export function assessRiskByRulesSafe(input: RiskRulesInput): RiskRulesResult {
  try {
    return assessRiskByRules(input);
  } catch {
    return resultOf([
      { rule: "F2", level: "high", reason: "The risk rules could not run.", files: [] },
    ]);
  }
}

/**
 * A dependency manifest or lock file by its name (package.json, a lock file, or another
 * manifest M3 knows). Used by the review scope rules of milestone 8 item 17.
 */
export function isDependencyFile(path: string): boolean {
  const name = baseName(normalize(path));
  return isPackageJson(name) || isLockFile(name) || DEPENDENCY_MANIFESTS.some((p) => p.test(name));
}
