import {
  assessRiskByRulesSafe,
  type FactoryConfig,
  maxRisk,
  type Project,
  type ProjectHost,
  ProjectVerifyConfigSchema,
  RISK_DEFAULTS,
  type RiskRuleHit,
  type RiskRulesInput,
  type RiskRulesResult,
  type Spec,
  type Verdict,
  type Workspace,
} from "@apptoria/core";
import { splitPatch } from "@apptoria/machines";

/** The `risk` block of `brain/factory.json` at the base commit. `invalid` when it does not parse. */
export type ProductRisk = { critical: string[]; autoMerge?: boolean; invalid?: string };

/** The risk settings of the factory config with their defaults (milestone 4 design 3.5). */
export function riskSettings(config: FactoryConfig): {
  autoMerge: boolean;
  skipModelWhenRulesHigh: boolean;
  installHook: boolean;
  maxPatchChars: number;
  mediumLines: number;
  mediumFiles: number;
  boundedMediumAutoMerge: boolean;
} {
  const r = config.risk ?? {};
  return {
    autoMerge: r.autoMerge ?? RISK_DEFAULTS.autoMerge,
    skipModelWhenRulesHigh: r.skipModelWhenRulesHigh ?? RISK_DEFAULTS.skipModelWhenRulesHigh,
    installHook: r.installHook ?? RISK_DEFAULTS.installHook,
    maxPatchChars: r.maxPatchChars ?? RISK_DEFAULTS.maxPatchChars,
    mediumLines: r.mediumLines ?? RISK_DEFAULTS.mediumLines,
    mediumFiles: r.mediumFiles ?? RISK_DEFAULTS.mediumFiles,
    boundedMediumAutoMerge: r.boundedMediumAutoMerge ?? RISK_DEFAULTS.boundedMediumAutoMerge,
  };
}

/**
 * Reads `brain/factory.json` at `baseSha`, like `verify/discover.ts`, so a task cannot change the
 * settings that judge it. A file that does not parse gives no critical list and is reported.
 */
export async function readProductRisk(
  host: Pick<ProjectHost, "readFileAt">,
  project: Project,
  baseSha: string,
): Promise<ProductRisk> {
  const text = await host.readFileAt(project, baseSha, "brain/factory.json");
  if (text === undefined) return { critical: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    return {
      critical: [],
      invalid: `brain/factory.json is not valid JSON: ${(error as Error).message}`,
    };
  }
  const parsed = ProjectVerifyConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return { critical: [], invalid: "brain/factory.json does not match its schema" };
  }
  const risk = parsed.data.risk;
  return {
    critical: risk?.critical ?? [],
    ...(risk?.autoMerge !== undefined ? { autoMerge: risk.autoMerge } : {}),
  };
}

const INVALID_CONFIG_HIT: RiskRuleHit = {
  rule: "F2",
  level: "high",
  reason: "The product's brain/factory.json at the base commit could not be read.",
  files: ["brain/factory.json"],
};

/** What the rules and the model see, and the rules' result (milestone 4 design 6.2 step 4). */
export type RiskInputs = {
  input: RiskRulesInput;
  rules: RiskRulesResult;
  patch: string;
  product: ProductRisk;
  /** Waived entries left out of M7 because the Operator accepted the finding (item 14). */
  operatorAcceptedNotWaived: number;
};

const isManifest = (path: string) => path === "package.json" || path.endsWith("/package.json");

/**
 * Collects the rule inputs from the host (the diff of the worktree against the base, every changed
 * `package.json` before and after), the spec, the verdict, and `brain/factory.json` at the base
 * commit, then runs the rules. A rule exception or an unreadable product config is `high` (F2).
 */
export async function assessRisk(input: {
  host: Pick<ProjectHost, "diff" | "readFileAt">;
  project: Project;
  ws: Workspace;
  headSha: string;
  spec: Pick<Spec, "sensitiveAreas">;
  verdict: Pick<Verdict, "waived">;
  config: FactoryConfig;
  /**
   * Ids of findings the Operator accepted (milestone 8 item 14). They are not waivers: a waived
   * entry for one of them does not count toward M7.
   */
  operatorAccepted?: ReadonlySet<string>;
}): Promise<RiskInputs> {
  const { host, project, ws } = input;
  const settings = riskSettings(input.config);
  const diff = await host.diff(ws, ws.baseSha);
  const product = await readProductRisk(host, project, ws.baseSha);
  const manifests: RiskRulesInput["manifests"] = [];
  for (const file of diff.files) {
    if (!isManifest(file.path)) continue;
    const before =
      file.status === "added" ? undefined : await host.readFileAt(project, ws.baseSha, file.path);
    const after =
      file.status === "deleted"
        ? undefined
        : await host.readFileAt(project, input.headSha, file.path);
    manifests.push({
      path: file.path,
      ...(before !== undefined ? { before } : {}),
      ...(after !== undefined ? { after } : {}),
    });
  }
  const notWaived = input.verdict.waived.filter(
    (w) => input.operatorAccepted?.has(w.findingId) ?? false,
  ).length;
  const rulesInput: RiskRulesInput = {
    files: diff.files.map((f) => ({
      path: f.path,
      status: f.status,
      additions: f.additions,
      deletions: f.deletions,
      binary: f.binary,
    })),
    addedLines: splitPatch(diff.patch),
    manifests,
    sensitiveAreas: input.spec.sensitiveAreas,
    waivedFindings: input.verdict.waived.length - notWaived,
    criticalGlobs: product.critical,
    thresholds: { mediumLines: settings.mediumLines, mediumFiles: settings.mediumFiles },
  };
  let rules = assessRiskByRulesSafe(rulesInput);
  if (product.invalid !== undefined) {
    const hits = [...rules.hits, INVALID_CONFIG_HIT];
    rules = {
      level: maxRisk(...hits.map((h) => h.level)),
      reasons: hits.map((h) => h.reason),
      hits,
    };
  }
  return {
    input: rulesInput,
    rules,
    patch: diff.patch,
    product,
    operatorAcceptedNotWaived: notWaived,
  };
}
