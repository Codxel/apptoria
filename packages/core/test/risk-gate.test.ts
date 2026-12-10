import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import { MergeDecisionSchema, OperatorDecisionSchema } from "../src/decision.js";
import { assertClientSafe, findLeaks } from "../src/leak-filter.js";
import {
  combineRisk,
  RISK_LEVELS,
  type Risk,
  type RiskLevel,
  type RiskModelResult,
} from "../src/risk.js";
import {
  BOUNDED_MEDIUM_EXCLUDED_RULES,
  type BoundedMediumInput,
  checkBoundedMedium,
  decideGate,
  GATE_BLOCKERS,
  type GateBlocker,
  gateAllowsMerge,
  gateClearsHead,
  gateTexts,
  isRouteFile,
  newRouteFiles,
  type RiskGateCheck,
  RiskGateCheckSchema,
} from "../src/risk-gate.js";

function risk(rules: RiskLevel, model: RiskModelResult): Risk {
  return combineRisk({
    schemaVersion: 1,
    taskId: "T-0001",
    round: 1,
    headSha: "abc",
    baseSha: "def",
    rulesVersion: 1,
    rules: { level: rules, reasons: [], hits: [] },
    model,
    stats: { files: 1, additions: 1, deletions: 0, patchTruncated: false },
    classifiedAt: "2026-12-07T05:10:56.873Z",
  });
}

const MODELS: RiskModelResult[] = [
  ...RISK_LEVELS.map((level) => ({ status: "classified" as const, level, reasons: ["r"] })),
  { status: "failed", reasons: ["r"] },
  { status: "skipped_budget", reasons: ["r"] },
  { status: "skipped_rules_high", reasons: ["r"] },
];

function check(over: Partial<RiskGateCheck> = {}): RiskGateCheck {
  const base = {
    schemaVersion: 1 as const,
    name: "risk-gate" as const,
    taskId: "T-0001",
    tenantId: "local",
    projectId: "notes",
    round: 1,
    headSha: "abc",
    baseBranch: "main",
    status: "completed" as const,
    conclusion: "success" as const,
    risk: "low" as const,
    blockers: [] as GateBlocker[],
    title: "Risk: low. Merges automatically.",
    summary: "s",
    completedAt: "2026-12-07T05:10:56.873Z",
  };
  return RiskGateCheckSchema.parse({ ...base, ...over });
}

const approval = {
  schemaVersion: 1 as const,
  taskId: "T-0001",
  decision: "approved" as const,
  decidedBy: "operator",
  role: "operator" as const,
  decidedAt: "2026-12-07T05:10:56.873Z",
  headSha: "abc",
  risk: null,
};

describe("decideGate (K4)", () => {
  it("succeeds in exactly one row of the full table", () => {
    const successes: string[] = [];
    for (const rules of RISK_LEVELS) {
      for (const model of MODELS) {
        for (const headMatches of [true, false]) {
          for (const upToDate of [true, false]) {
            for (const autoMerge of [true, false]) {
              const r = risk(rules, model);
              const gate = decideGate({ risk: r, headMatches, upToDate, autoMerge });
              expect(gate.conclusion === "success").toBe(gate.blockers.length === 0);
              const row = `${rules} ${model.status} ${model.level} ${headMatches} ${upToDate} ${autoMerge}`;
              if (gate.conclusion === "success") successes.push(row);
              // The blockers follow the stated order.
              const order = ["head_changed", "risk", "base_moved", "auto_merge_off"];
              const rank = (b: GateBlocker) =>
                order.indexOf(
                  b === "risk_high" || b === "risk_medium" || b === "classifier_unavailable"
                    ? "risk"
                    : b,
                );
              expect(gate.blockers.map(rank)).toEqual([...gate.blockers.map(rank)].sort());
              expect(gate.blockers.includes("head_changed")).toBe(!headMatches);
              expect(gate.blockers.includes("base_moved")).toBe(!upToDate);
              expect(gate.blockers.includes("auto_merge_off")).toBe(!autoMerge);
              const riskBlockers = gate.blockers.filter(
                (b) => b === "risk_high" || b === "risk_medium" || b === "classifier_unavailable",
              );
              expect(riskBlockers.length).toBe(r.final === "low" ? 0 : 1);
            }
          }
        }
      }
    }
    expect(successes).toEqual(["low classified low true true true"]);
  });

  it("names the classifier only when it alone made the change high", () => {
    const blockersOf = (rules: RiskLevel, model: RiskModelResult) =>
      decideGate({ risk: risk(rules, model), headMatches: true, upToDate: true, autoMerge: true })
        .blockers;
    expect(blockersOf("low", { status: "failed", reasons: [] })).toEqual([
      "classifier_unavailable",
    ]);
    expect(blockersOf("medium", { status: "skipped_budget", reasons: [] })).toEqual([
      "classifier_unavailable",
    ]);
    expect(blockersOf("high", { status: "failed", reasons: [] })).toEqual(["risk_high"]);
    expect(blockersOf("high", { status: "skipped_rules_high", reasons: [] })).toEqual([
      "risk_high",
    ]);
    expect(blockersOf("low", { status: "classified", level: "medium", reasons: [] })).toEqual([
      "risk_medium",
    ]);
    expect(blockersOf("low", { status: "classified", level: "high", reasons: [] })).toEqual([
      "risk_high",
    ]);
  });

  it("puts a changed head first and automatic merge off last", () => {
    expect(
      decideGate({
        risk: risk("high", { status: "skipped_rules_high", reasons: [] }),
        headMatches: false,
        upToDate: false,
        autoMerge: false,
      }).blockers,
    ).toEqual(["head_changed", "risk_high", "base_moved", "auto_merge_off"]);
  });
});

describe("RiskGateCheckSchema", () => {
  it("requires success exactly when there is no blocker", () => {
    expect(() => check()).not.toThrow();
    expect(() => check({ conclusion: "action_required", blockers: ["risk_high"] })).not.toThrow();
    expect(() => check({ blockers: ["risk_high"] })).toThrow();
    expect(() => check({ conclusion: "action_required" })).toThrow();
    expect(RiskGateCheckSchema.safeParse({ ...check(), extra: 1 }).success).toBe(false);
  });
});

describe("gateAllowsMerge (K4)", () => {
  it("lets the factory merge only a successful check of the same head", () => {
    expect(gateAllowsMerge({ headSha: "abc", actor: "factory", check: check() })).toEqual({
      allowed: true,
    });
    expect(gateAllowsMerge({ headSha: "abc", actor: "factory" }).allowed).toBe(false);
    expect(gateAllowsMerge({ headSha: "zzz", actor: "factory", check: check() }).allowed).toBe(
      false,
    );
    const blocked = check({ conclusion: "action_required", blockers: ["base_moved"] });
    expect(gateAllowsMerge({ headSha: "abc", actor: "factory", check: blocked }).allowed).toBe(
      false,
    );
    // An Operator approval does not let the factory merge.
    expect(gateAllowsMerge({ headSha: "abc", actor: "factory", decision: approval }).allowed).toBe(
      false,
    );
  });

  it("lets the Operator merge only an approval of the same head", () => {
    expect(gateAllowsMerge({ headSha: "abc", actor: "operator", decision: approval })).toEqual({
      allowed: true,
    });
    expect(gateAllowsMerge({ headSha: "abc", actor: "operator" }).allowed).toBe(false);
    expect(gateAllowsMerge({ headSha: "zzz", actor: "operator", decision: approval }).allowed).toBe(
      false,
    );
    expect(
      gateAllowsMerge({
        headSha: "abc",
        actor: "operator",
        decision: { ...approval, decision: "changes_requested" },
      }).allowed,
    ).toBe(false);
    // A successful check alone is not an Operator approval.
    expect(gateAllowsMerge({ headSha: "abc", actor: "operator", check: check() }).allowed).toBe(
      false,
    );
  });

  it("clears a head for the hook when either rule holds", () => {
    expect(gateClearsHead({ headSha: "abc", check: check() }).allowed).toBe(true);
    expect(gateClearsHead({ headSha: "abc", decision: approval }).allowed).toBe(true);
    expect(gateClearsHead({ headSha: "abc" }).allowed).toBe(false);
    expect(
      gateClearsHead({
        headSha: "abc",
        check: check({ conclusion: "action_required", blockers: ["risk_high"] }),
        decision: { ...approval, headSha: "old" },
      }).allowed,
    ).toBe(false);
  });
});

describe("MergeDecisionSchema (K5)", () => {
  const riskBlock = {
    final: "low" as const,
    rules: "low" as const,
    model: "low" as const,
    modelStatus: "classified" as const,
    gate: "success" as const,
  };
  const auto = {
    ...approval,
    decision: "auto_merged" as const,
    decidedBy: "factory",
    role: "factory" as const,
    risk: riskBlock,
    merge: { baseBranch: "main", mergeSha: "m", strategy: "merge_commit" as const },
  };

  it("parses milestone 3 records with risk null, through the old name too", () => {
    expect(MergeDecisionSchema.parse(approval)).toEqual(approval);
    expect(OperatorDecisionSchema.parse(approval)).toEqual(approval);
    expect(
      MergeDecisionSchema.safeParse({
        ...approval,
        decision: "changes_requested",
        comments: "More.",
      }).success,
    ).toBe(true);
  });

  it("parses an automatic merge of a low-risk change and an approval with a risk block", () => {
    expect(MergeDecisionSchema.parse(auto)).toEqual(auto);
    expect(
      MergeDecisionSchema.safeParse({
        ...approval,
        risk: {
          ...riskBlock,
          final: "high",
          rules: "high",
          model: null,
          modelStatus: "skipped_rules_high",
          gate: "action_required",
        },
      }).success,
    ).toBe(true);
  });

  it("parses an automatic merge of a medium change only through the bounded check (item 13)", () => {
    const medium = { ...riskBlock, final: "medium" as const };
    expect(
      MergeDecisionSchema.safeParse({ ...auto, risk: { ...medium, boundedMedium: true } }).success,
    ).toBe(true);
    expect(
      MergeDecisionSchema.safeParse({ ...auto, risk: { ...medium, boundedMedium: false } }).success,
    ).toBe(false);
    expect(
      MergeDecisionSchema.safeParse({
        ...auto,
        risk: { ...riskBlock, final: "high", boundedMedium: true },
      }).success,
    ).toBe(false);
  });

  it("rejects an automatic merge with medium risk, a failed gate, no risk, or by the Operator", () => {
    expect(
      MergeDecisionSchema.safeParse({ ...auto, risk: { ...riskBlock, final: "medium" } }).success,
    ).toBe(false);
    expect(
      MergeDecisionSchema.safeParse({ ...auto, risk: { ...riskBlock, gate: "action_required" } })
        .success,
    ).toBe(false);
    expect(MergeDecisionSchema.safeParse({ ...auto, risk: null }).success).toBe(false);
    expect(MergeDecisionSchema.safeParse({ ...auto, role: "operator" }).success).toBe(false);
    expect(MergeDecisionSchema.safeParse({ ...approval, role: "factory" }).success).toBe(false);
  });
});

describe("gate texts (K7)", () => {
  const providers = [...new Set(Object.values(factoryConfig.machines).map((m) => m.provider))];
  const models = Object.values(factoryConfig.machines).flatMap((m) => [
    m.model,
    ...(m.fallback ? [m.fallback.model] : []),
  ]);
  const extraTerms = [...providers, ...models];

  function* allTexts() {
    for (const level of RISK_LEVELS) {
      yield gateTexts({ risk: level, conclusion: "success", blockers: [] });
      for (const blocker of GATE_BLOCKERS) {
        yield gateTexts({ risk: level, conclusion: "action_required", blockers: [blocker] });
      }
      yield gateTexts({
        risk: level,
        conclusion: "action_required",
        blockers: ["head_changed", "classifier_unavailable", "base_moved", "auto_merge_off"],
      });
    }
  }

  it("are client-safe for every conclusion and blocker", () => {
    for (const texts of allTexts()) {
      expect(() => assertClientSafe(texts, { extraTerms })).not.toThrow();
      expect(texts.title).toMatch(/^Risk: (low|medium|high)\. /);
    }
  });

  it("read as the design's examples", () => {
    expect(gateTexts({ risk: "low", conclusion: "success", blockers: [] }).title).toBe(
      "Risk: low. Merges automatically.",
    );
    expect(
      gateTexts({ risk: "high", conclusion: "action_required", blockers: ["risk_high"] }).title,
    ).toBe("Risk: high. Waiting for approval.");
    expect(
      gateTexts({ risk: "low", conclusion: "action_required", blockers: ["base_moved"] }).title,
    ).toBe("Risk: low. Waiting for approval: the default branch moved since this change started.");
  });

  it("leaves the leak filter flagging the machine name", () => {
    expect(findLeaks("the risk classifier said so").length).toBeGreaterThan(0);
    expect(findLeaks("riskClassifier").length).toBeGreaterThan(0);
  });
});

describe("bounded medium auto merge (milestone 8 items 13 and 14)", () => {
  const mediumRisk = (hits: string[] = ["M1"], model: RiskLevel = "medium") =>
    combineRisk({
      schemaVersion: 1,
      taskId: "T-0001",
      round: 1,
      headSha: "abc",
      baseSha: "def",
      rulesVersion: 2,
      rules: {
        level: hits.some((h) => /^[HSF]/.test(h)) ? "high" : hits.length > 0 ? "medium" : "low",
        reasons: hits.map((h) => `reason ${h}`),
        hits: hits.map((rule) => ({
          rule,
          level: /^[HSF]/.test(rule) ? ("high" as const) : ("medium" as const),
          reason: `reason ${rule}`,
          files: [],
        })),
      },
      model: { status: "classified", level: model, reasons: ["r"] },
      stats: { files: 1, additions: 1, deletions: 0, patchTruncated: false },
      classifiedAt: "2026-12-07T05:10:56.873Z",
    });
  const file = (path: string, lines = 10, status: "added" | "modified" = "modified") => ({
    path,
    status,
    additions: lines,
    deletions: 0,
    binary: false,
  });
  const clean = (over: Partial<BoundedMediumInput> = {}): BoundedMediumInput => ({
    risk: mediumRisk(),
    review: { round: 1, decision: "approve", decidedBy: "approver", waived: 0, severeFindings: 0 },
    operatorAccepted: 0,
    verification: { passed: true, testsRun: true },
    files: [file("src/components/Orders.tsx", 120)],
    headFiles: ["src/components/Orders.tsx"],
    upToDate: true,
    manualMerge: false,
    taskKind: "feature",
    ...over,
  });
  const failed = (over: Partial<BoundedMediumInput>) => {
    const r = checkBoundedMedium(clean(over));
    expect(r.eligible).toBe(false);
    return { failed: r.failed, detail: r.detail };
  };

  it("is eligible when every condition holds", () => {
    expect(checkBoundedMedium(clean())).toEqual({ eligible: true });
    expect(checkBoundedMedium(clean({ review: { ...clean().review, decidedBy: "rule" } }))).toEqual(
      { eligible: true },
    );
  });

  it("condition 1: both levels at most medium", () => {
    expect(failed({ risk: mediumRisk(["M1"], "high") })).toEqual({
      failed: "levels",
      detail: "the rules or the classifier rate it high",
    });
    const unavailable = combineRisk({
      ...mediumRisk(),
      model: { status: "failed", reasons: ["x"] },
    });
    expect(failed({ risk: unavailable }).failed).toBe("levels");
  });

  it("condition 2: a clean first review round", () => {
    const review = clean().review;
    expect(failed({ review: { ...review, round: 2 } })).toEqual({
      failed: "review",
      detail: "2 review rounds",
    });
    expect(failed({ review: { ...review, decidedBy: "operator" } }).failed).toBe("review");
    expect(failed({ review: { ...review, decision: "changes_requested" } }).failed).toBe("review");
    expect(failed({ review: { ...review, severeFindings: 1 } }).detail).toBe(
      "a review found a high or critical issue",
    );
    expect(failed({ review: { ...review, waived: 1 } }).detail).toBe(
      "the approval waived a finding",
    );
  });

  it("condition 3 (item 14): an Operator-accepted finding stops it", () => {
    expect(failed({ operatorAccepted: 1 })).toEqual({
      failed: "operator_accepted",
      detail: "you accepted a finding",
    });
    expect(failed({ operatorAccepted: 2 }).detail).toBe("you accepted 2 findings");
  });

  it("condition 4: verification passed with tests on the head", () => {
    const { verification: _v, ...noReport } = clean();
    expect(checkBoundedMedium(noReport).failed).toBe("verification");
    expect(failed({ verification: { passed: false, testsRun: true } }).failed).toBe("verification");
    expect(failed({ verification: { passed: true, testsRun: false } }).failed).toBe("verification");
  });

  it("condition 5: no dependency, M5, or path rule hit", () => {
    expect(failed({ risk: mediumRisk(["M1", "M3"]) })).toEqual({
      failed: "rules",
      detail: "it touches dependencies",
    });
    expect(failed({ risk: mediumRisk(["M5"]) }).failed).toBe("rules");
    expect(checkBoundedMedium(clean({ risk: mediumRisk(["M4"]) })).eligible).toBe(true);
    // A path rule is high, so the levels condition catches it first; the rule list stays complete.
    for (const rule of "F1 F2 H1 H2 H3 H4 H5 H6 H7 H8 S1".split(" ")) {
      expect(BOUNDED_MEDIUM_EXCLUDED_RULES).toContain(rule);
    }
    expect(checkBoundedMedium(clean({ risk: mediumRisk(["M2", "M6"]) }))).toEqual({
      eligible: true,
    });
  });

  it("condition 6: no new page or API route in a new folder", () => {
    expect(
      failed({
        files: [file("app/orders/page.tsx", 20, "added")],
        headFiles: ["app/page.tsx", "app/orders/page.tsx"],
      }),
    ).toEqual({ failed: "new_route", detail: "it adds a new page or API route" });
    expect(
      failed({
        files: [file("src/app/api/orders/route.ts", 20, "added")],
        headFiles: ["src/app/api/orders/route.ts"],
      }).failed,
    ).toBe("new_route");
    expect(
      failed({ files: [file("pages/reports.tsx", 20, "added")], headFiles: ["pages/reports.tsx"] })
        .failed,
    ).toBe("new_route");
    // Under a route folder that already existed.
    expect(
      checkBoundedMedium(
        clean({
          files: [file("app/orders/page.tsx", 20, "added")],
          headFiles: ["app/orders/layout.tsx", "app/orders/page.tsx"],
        }),
      ).eligible,
    ).toBe(true);
    // An edited route file is not new.
    expect(
      checkBoundedMedium(
        clean({ files: [file("app/orders/page.tsx", 20)], headFiles: ["app/orders/page.tsx"] }),
      ).eligible,
    ).toBe(true);
  });

  it("names route files of the web stack", () => {
    expect(isRouteFile("app/page.tsx")).toBe(true);
    expect(isRouteFile("app/(shop)/cart/page.jsx")).toBe(true);
    expect(isRouteFile("src\\app\\api\\x\\route.ts")).toBe(true);
    expect(isRouteFile("pages/api/health.ts")).toBe(true);
    expect(isRouteFile("app/orders/OrderList.tsx")).toBe(false);
    expect(isRouteFile("src/components/page.css")).toBe(false);
    expect(newRouteFiles([file("app/x/page.tsx", 1, "added")], ["app/x/page.tsx"])).toEqual([
      "app/x/page.tsx",
    ]);
  });

  it("condition 7: under 400 changed lines outside tests", () => {
    expect(failed({ files: [file("src/components/A.tsx", 400)] })).toEqual({
      failed: "size",
      detail: "400 changed lines outside tests",
    });
    expect(
      checkBoundedMedium(
        clean({ files: [file("src/components/A.tsx", 399), file("test/a.test.mjs", 2000)] }),
      ).eligible,
    ).toBe(true);
  });

  it("conditions 8 and 9: up to date, no manual merge, not a new project", () => {
    expect(failed({ upToDate: false }).failed).toBe("branch");
    expect(failed({ manualMerge: true })).toEqual({
      failed: "branch",
      detail: "the task asked for manual merge",
    });
    expect(failed({ taskKind: "new_project" })).toEqual({
      failed: "new_project",
      detail: "it is a new project",
    });
  });

  it("reports the first failed condition", () => {
    expect(
      failed({
        review: { ...clean().review, round: 3 },
        operatorAccepted: 1,
        taskKind: "new_project",
      }).failed,
    ).toBe("review");
  });

  it("lets a medium change pass the gate only when eligible", () => {
    const r = mediumRisk();
    const base = { risk: r, headMatches: true, upToDate: true, autoMerge: true };
    expect(decideGate(base).blockers).toEqual(["risk_medium"]);
    expect(
      decideGate({ ...base, boundedMedium: { eligible: false, failed: "review" } }).blockers,
    ).toEqual(["risk_medium"]);
    expect(decideGate({ ...base, boundedMedium: { eligible: true } })).toEqual({
      conclusion: "success",
      blockers: [],
    });
    // Never for high, and the other blockers still apply.
    const high = mediumRisk(["H1"]);
    expect(decideGate({ ...base, risk: high, boundedMedium: { eligible: true } }).blockers).toEqual(
      ["risk_high"],
    );
    expect(
      decideGate({ ...base, autoMerge: false, boundedMedium: { eligible: true } }).blockers,
    ).toEqual(["auto_merge_off"]);
  });

  it("item 14: an Operator-accepted finding blocks automatic merge at any risk", () => {
    const low = risk("low", { status: "classified", level: "low", reasons: [] });
    const base = { risk: low, headMatches: true, upToDate: true, autoMerge: true };
    expect(decideGate(base).conclusion).toBe("success");
    expect(decideGate({ ...base, operatorAccepted: true })).toEqual({
      conclusion: "action_required",
      blockers: ["operator_accepted"],
    });
    expect(
      gateTexts({ risk: "low", conclusion: "action_required", blockers: ["operator_accepted"] })
        .title,
    ).toBe("Risk: low. Waiting for approval: a review finding was accepted without a change.");
  });

  it("records the check and writes client-safe texts", () => {
    const pass = gateTexts({ risk: "medium", conclusion: "success", blockers: [] });
    expect(pass.title).toBe("Risk: medium. Merges automatically.");
    const wait = gateTexts({
      risk: "medium",
      conclusion: "action_required",
      blockers: ["risk_medium"],
      boundedDetail: "2 review rounds",
    });
    expect(wait.summary).toBe(
      "Waiting for approval because the change is medium risk (2 review rounds).",
    );
    for (const text of [pass.title, pass.summary, wait.title, wait.summary]) {
      expect(findLeaks(text)).toEqual([]);
    }
    expect(
      check({
        conclusion: "action_required",
        risk: "medium",
        blockers: ["risk_medium"],
        boundedMedium: { eligible: false, failed: "review", detail: "2 review rounds" },
      }).boundedMedium?.failed,
    ).toBe("review");
    // A check written before milestone 8 still parses.
    expect(check().boundedMedium).toBeUndefined();
  });
});
