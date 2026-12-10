import { describe, expect, it } from "vitest";
import { maxRisk, RISK_DEFAULTS, RISK_LEVELS } from "../src/risk.js";
import {
  assessRiskByRules,
  assessRiskByRulesSafe,
  changedLinesOutsideTests,
  isTestPath,
  RISK_RULES_VERSION,
  type RiskRulesInput,
} from "../src/risk-rules.js";
import { SENSITIVE_PATH_PATTERNS } from "../src/sensitive-paths.js";
import { riskFixture, riskFixtureNames } from "./risk-fixture.js";

/** The fixture table of milestone 4 design section 13 (K1). */
const TABLE: Record<string, { level: "low" | "medium" | "high"; rules: string[] }> = {
  "copy-change": { level: "low", rules: [] },
  "css-only": { level: "low", rules: [] },
  "locale-json": { level: "low", rules: [] },
  "docs-md": { level: "low", rules: [] },
  "image-added": { level: "low", rules: [] },
  "component-renamed": { level: "low", rules: [] },
  "component-with-test": { level: "low", rules: [] },
  "design-tokens-css": { level: "low", rules: [] },
  "sql-migration": { level: "high", rules: ["H1"] },
  "prisma-schema": { level: "high", rules: ["H1"] },
  "drizzle-folder": { level: "high", rules: ["H1"] },
  "django-models": { level: "high", rules: ["H1"] },
  "auth-middleware": { level: "high", rules: ["H2"] },
  "login-form-component": { level: "high", rules: ["H2"] },
  "session-util": { level: "high", rules: ["H2"] },
  "roles-file": { level: "high", rules: ["H2"] },
  "stripe-checkout": { level: "high", rules: ["H3"] },
  "invoice-pdf": { level: "high", rules: ["H3"] },
  "pagos-folder": { level: "high", rules: ["H3"] },
  "github-workflow": { level: "high", rules: ["H4"] },
  dockerfile: { level: "high", rules: ["H4"] },
  "env-example": { level: "high", rules: ["H4"] },
  npmrc: { level: "high", rules: ["H4"] },
  "husky-hook": { level: "high", rules: ["H4"] },
  "brain-decision": { level: "high", rules: ["H5"] },
  "brain-factory-json": { level: "high", rules: ["H5"] },
  "deleted-test": { level: "high", rules: ["H6"] },
  "deleted-source": { level: "high", rules: ["H6"] },
  "critical-glob": { level: "high", rules: ["H7"] },
  "package-scripts": { level: "high", rules: ["H8"] },
  "package-unparsable": { level: "high", rules: ["H8"] },
  "spec-declares-payments": { level: "high", rules: ["S1"] },
  "empty-diff": { level: "high", rules: ["F1"] },
  "new-dependency": { level: "medium", rules: ["M3"] },
  "lockfile-only": { level: "medium", rules: ["M3"] },
  "requirements-txt": { level: "medium", rules: ["M3"] },
  "package-version-only": { level: "medium", rules: ["M5"] },
  "api-route": { level: "medium", rules: ["M4"] },
  "openapi-file": { level: "medium", rules: ["M4"] },
  "backend-util": { level: "medium", rules: ["M5"] },
  "big-copy-change": { level: "medium", rules: ["M1"] },
  "many-css-files": { level: "medium", rules: ["M2"] },
  "sql-in-component": { level: "medium", rules: ["M6"] },
  "use-server-in-component": { level: "medium", rules: ["M6"] },
  "fetch-in-component": { level: "medium", rules: ["M6"] },
  "script-in-svg": { level: "medium", rules: ["M6"] },
  "waived-finding": { level: "medium", rules: ["M7"] },
};

function input(over: Partial<RiskRulesInput> = {}): RiskRulesInput {
  return {
    files: [],
    addedLines: {},
    manifests: [],
    sensitiveAreas: [],
    waivedFindings: 0,
    criticalGlobs: [],
    thresholds: { mediumLines: RISK_DEFAULTS.mediumLines, mediumFiles: RISK_DEFAULTS.mediumFiles },
    ...over,
  };
}

const modified = (path: string) => ({
  path,
  status: "modified" as const,
  additions: 1,
  deletions: 1,
  binary: false,
});

describe("risk rule fixtures (K1)", () => {
  it("has exactly the fixtures of the design table", () => {
    expect(riskFixtureNames()).toEqual(Object.keys(TABLE).sort());
  });

  for (const name of Object.keys(TABLE)) {
    it(`${name} is ${TABLE[name]?.level} with ${TABLE[name]?.rules.join(", ") || "no rule"}`, () => {
      const fixture = riskFixture(name);
      expect(fixture.expected).toEqual(TABLE[name]);
      const result = assessRiskByRules(fixture.input);
      expect(result.hits.map((h) => h.rule)).toEqual(fixture.expected.rules);
      expect(result.level).toBe(fixture.expected.level);
      expect(result.reasons).toEqual(result.hits.map((h) => h.reason));
    });
  }

  it("names the matching files in each hit", () => {
    const result = assessRiskByRules(riskFixture("new-dependency").input);
    expect(result.hits[0]?.files).toEqual(["package.json", "pnpm-lock.yaml"]);
    const many = assessRiskByRules(riskFixture("many-css-files").input);
    expect(many.hits[0]?.files).toEqual([]);
  });

  it("reads the added lines of the patch for the content markers", () => {
    const fixture = riskFixture("sql-in-component");
    expect(fixture.input.addedLines["src/components/Welcome.tsx"]).toContain(
      'const query = "select title from notes where id = 1";',
    );
    // Without the patch the marker is unknown and nothing fires.
    expect(assessRiskByRules({ ...fixture.input, addedLines: {} }).level).toBe("low");
  });
});

describe("risk rule guarantees (K2)", () => {
  const samples = [
    "migrations/0001_init.sql",
    "db/migration/0002.sql",
    "prisma/schema.prisma",
    "src/drizzle/meta.ts",
    "schema.sql",
    "src/auth/index.ts",
    "src/components/LoginButton.tsx",
    "src/lib/session.ts",
    "src/pages/password-reset.tsx",
    "src/oauth/callback.ts",
    "src/lib/jwt.ts",
    "src/components/Authors.tsx",
    "src/payments/charge.ts",
    "src/components/BillingPanel.tsx",
    "src/lib/invoice.ts",
    "src/stripe.ts",
    "src/pages/checkout.tsx",
    "docs/billing.md",
    "src\\auth\\windows.ts",
    "src/components/Welcome.tsx",
    "src/styles/app.css",
    "README.md",
  ];

  it("makes every path that matches the plan approval patterns high", () => {
    let matched = 0;
    for (const path of samples) {
      const normalized = path.replaceAll("\\", "/");
      const sensitive = Object.values(SENSITIVE_PATH_PATTERNS).some((ps) =>
        ps.some((p) => p.test(normalized)),
      );
      const result = assessRiskByRules(input({ files: [modified(path)] }));
      if (sensitive) {
        matched += 1;
        expect(result.level, path).toBe("high");
      }
    }
    expect(matched).toBeGreaterThan(15);
  });

  it("never returns a level below a hit", () => {
    for (const name of riskFixtureNames()) {
      const result = assessRiskByRules(riskFixture(name).input);
      for (const hit of result.hits) {
        expect(RISK_LEVELS.indexOf(result.level)).toBeGreaterThanOrEqual(
          RISK_LEVELS.indexOf(hit.level),
        );
      }
      expect(result.level).toBe(
        result.hits.length === 0 ? "low" : maxRisk(...result.hits.map((h) => h.level)),
      );
    }
  });

  it("only raises: adding a file never lowers the level", () => {
    // empty-diff is high only because nothing changed (F1); adding a file ends that case.
    for (const name of riskFixtureNames().filter((n) => n !== "empty-diff")) {
      const fixture = riskFixture(name);
      const base = assessRiskByRules(fixture.input).level;
      for (const extra of ["src/components/Footer.tsx", "migrations/0009.sql", "src/lib/x.ts"]) {
        const more = assessRiskByRules({
          ...fixture.input,
          files: [...fixture.input.files, modified(extra)],
        }).level;
        expect(RISK_LEVELS.indexOf(more), `${name} + ${extra}`).toBeGreaterThanOrEqual(
          RISK_LEVELS.indexOf(base),
        );
      }
    }
  });

  it("is high through the caller's guard when the input throws", () => {
    const throwing = input({ files: [modified("src/components/Welcome.tsx")] });
    Object.defineProperty(throwing, "criticalGlobs", {
      get() {
        throw new Error("boom");
      },
    });
    expect(() => assessRiskByRules(throwing)).toThrow("boom");
    expect(assessRiskByRulesSafe(throwing)).toEqual({
      level: "high",
      reasons: ["The risk rules could not run."],
      hits: [{ rule: "F2", level: "high", reason: "The risk rules could not run.", files: [] }],
    });
  });

  it("treats a changed package.json with no manifest text as unreadable", () => {
    const result = assessRiskByRules(input({ files: [modified("package.json")] }));
    expect(result.hits.map((h) => h.rule)).toEqual(["H8"]);
  });

  it("ignores key order in package.json and compares paths with forward slashes", () => {
    const before = JSON.stringify({ scripts: { a: "1", b: "2" }, dependencies: { x: "1" } });
    const after = JSON.stringify({ dependencies: { x: "1" }, scripts: { b: "2", a: "1" } });
    const result = assessRiskByRules(
      input({
        files: [modified("web\\package.json")],
        manifests: [{ path: "web/package.json", before, after }],
      }),
    );
    expect(result.hits.map((h) => h.rule)).toEqual(["M5"]);
  });

  it("keeps at most ten files per hit", () => {
    const files = Array.from({ length: 12 }, (_, i) => modified(`migrations/${i}.sql`));
    const result = assessRiskByRules(input({ files }));
    expect(result.hits.find((h) => h.rule === "H1")?.files).toHaveLength(10);
  });
});

describe("milestone 8 rules (items 9 and 10)", () => {
  const sized = (path: string, lines: number, status: "added" | "modified" = "modified") => ({
    path,
    status,
    additions: lines,
    deletions: 0,
    binary: false,
  });

  it("raises the rules version once for the milestone", () => {
    expect(RISK_RULES_VERSION).toBe(2);
  });

  it("M1 counts only lines outside test files", () => {
    const tests = assessRiskByRules(
      input({
        files: [
          sized("src/components/Welcome.tsx", 100),
          sized("test/welcome.test.mjs", 500),
          sized("src/__tests__/big.ts", 300),
        ],
      }),
    );
    expect(tests.hits.map((h) => h.rule)).toEqual([]);
    expect(tests.level).toBe("low");
    const product = assessRiskByRules(input({ files: [sized("src/components/Welcome.tsx", 401)] }));
    expect(product.hits.map((h) => h.rule)).toEqual(["M1"]);
    expect(product.reasons[0]).toBe("The change has more than 400 changed lines outside tests.");
  });

  it("counts the same lines for M1 and for the bounded medium limit", () => {
    expect(
      changedLinesOutsideTests([
        sized("src/a.ts", 10),
        sized("src/a.test.ts", 50),
        sized("pnpm-lock.yaml", 900),
        { ...sized("public/logo.png", 0), binary: true },
      ]),
    ).toBe(10);
  });

  it("M2 still counts test files", () => {
    const files = Array.from({ length: 16 }, (_, i) => modified(`test/t${i}.test.mjs`));
    expect(assessRiskByRules(input({ files })).hits.map((h) => h.rule)).toEqual(["M2"]);
  });

  it("M6 no longer applies to test files, and still applies to UI files", () => {
    const testFile = assessRiskByRules(
      input({
        files: [modified("test/api.test.mjs")],
        addedLines: { "test/api.test.mjs": ['const res = await fetch("/api/orders");'] },
      }),
    );
    expect(testFile.hits.map((h) => h.rule)).toEqual([]);
    const ui = assessRiskByRules(
      input({
        files: [modified("src/components/Orders.tsx")],
        addedLines: { "src/components/Orders.tsx": ['const res = await fetch("/api/orders");'] },
      }),
    );
    expect(ui.hits.map((h) => h.rule)).toEqual(["M6"]);
  });

  it("deleting a test file stays H6", () => {
    const result = assessRiskByRules(
      input({ files: [{ ...modified("test/old.test.mjs"), status: "deleted" }] }),
    );
    expect(result.hits.map((h) => h.rule)).toEqual(["H6"]);
  });

  it("H8 does not fire for a package.json the change creates; M3 still does", () => {
    const after = JSON.stringify({
      name: "app",
      scripts: { dev: "next dev", test: "node --test" },
      dependencies: { next: "15.0.0" },
    });
    const created = assessRiskByRules(
      input({
        files: [sized("package.json", 8, "added")],
        manifests: [{ path: "package.json", after }],
      }),
    );
    expect(created.hits.map((h) => h.rule)).toEqual(["M3"]);
    expect(created.level).toBe("medium");
  });

  it("keeps H8 for an unreadable new manifest and for scripts of an existing one", () => {
    const unreadable = assessRiskByRules(
      input({
        files: [sized("package.json", 3, "added")],
        manifests: [{ path: "package.json", after: "{ not json" }],
      }),
    );
    expect(unreadable.hits.map((h) => h.rule)).toEqual(["H8"]);
    const missing = assessRiskByRules(input({ files: [sized("package.json", 3, "added")] }));
    expect(missing.hits.map((h) => h.rule)).toEqual(["H8"]);
    const edited = assessRiskByRules(
      input({
        files: [modified("package.json")],
        manifests: [
          {
            path: "package.json",
            before: JSON.stringify({ scripts: { test: "a" } }),
            after: JSON.stringify({ scripts: { test: "b" } }),
          },
        ],
      }),
    );
    expect(edited.hits.map((h) => h.rule)).toEqual(["H8"]);
    // A manifest listed as added that had a version before is not new.
    const readded = assessRiskByRules(
      input({
        files: [sized("package.json", 3, "added")],
        manifests: [
          {
            path: "package.json",
            before: JSON.stringify({ scripts: { test: "a" } }),
            after: JSON.stringify({ scripts: { test: "b" } }),
          },
        ],
      }),
    );
    expect(readded.hits.map((h) => h.rule)).toEqual(["H8"]);
  });

  it("isTestPath reads Windows separators", () => {
    expect(isTestPath("src\\__tests__\\a.ts")).toBe(true);
    expect(isTestPath("src/a.spec.tsx")).toBe(true);
    expect(isTestPath("src/contest.ts")).toBe(false);
  });
});
