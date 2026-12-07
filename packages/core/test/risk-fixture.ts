import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { splitPatch } from "../../machines/src/risk/patch.js";
import { RISK_DEFAULTS, type RiskLevel } from "../src/risk.js";
import type { RiskRulesInput } from "../src/risk-rules.js";

const ROOT = fileURLToPath(new URL("./fixtures/risk/", import.meta.url));

/** `fixtures/risk/<name>/case.json`: the rule inputs that do not come from the patch. */
type RiskCase = {
  description: string;
  files: RiskRulesInput["files"];
  manifests?: RiskRulesInput["manifests"];
  sensitiveAreas?: RiskRulesInput["sensitiveAreas"];
  waivedFindings?: number;
  criticalGlobs?: string[];
  thresholds?: RiskRulesInput["thresholds"];
  expect: { level: RiskLevel; rules: string[] };
};

export type RiskFixture = {
  name: string;
  description: string;
  /** `diff.patch`, as `ProjectHost.diff` returns it. */
  patch: string;
  input: RiskRulesInput;
  expected: { level: RiskLevel; rules: string[] };
};

/** Every fixture folder name. */
export function riskFixtureNames(): string[] {
  return readdirSync(ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
}

/** Loads `packages/core/test/fixtures/risk/<name>/case.json` and `diff.patch`. */
export function riskFixture(name: string): RiskFixture {
  const dir = `${ROOT}${name}/`;
  const c = JSON.parse(readFileSync(`${dir}case.json`, "utf8")) as RiskCase;
  const patch = readFileSync(`${dir}diff.patch`, "utf8");
  return {
    name,
    description: c.description,
    patch,
    input: {
      files: c.files,
      addedLines: splitPatch(patch),
      manifests: c.manifests ?? [],
      sensitiveAreas: c.sensitiveAreas ?? [],
      waivedFindings: c.waivedFindings ?? 0,
      criticalGlobs: c.criticalGlobs ?? [],
      thresholds: c.thresholds ?? {
        mediumLines: RISK_DEFAULTS.mediumLines,
        mediumFiles: RISK_DEFAULTS.mediumFiles,
      },
    },
    expected: c.expect,
  };
}
