import type { CiReport, FactoryConfig, Finding, Review, Verdict } from "@apptoria/core";
import { ReviewBundleSchema, ReviewSchema } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import {
  buildReviewBundle,
  bundleCi,
  carriedReview,
  detectUi,
  type HostDiff,
  isLockfile,
  isUiPath,
  MAX_FILE_DIFF,
  MAX_INLINE_DIFF,
  planReviewers,
  shapeDiff,
  splitAllowance,
  splitPatch,
} from "../src/index.js";
import { testConfig } from "./helpers.js";

function chunk(path: string, body: string): string {
  return `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n${body}\n`;
}

function file(path: string, extra: Partial<HostDiff["files"][number]> = {}) {
  return { path, status: "modified" as const, additions: 1, deletions: 1, binary: false, ...extra };
}

describe("diff shaping", () => {
  it("recognizes lockfiles on any platform", () => {
    expect(isLockfile("pnpm-lock.yaml")).toBe(true);
    expect(isLockfile("apps/web/package-lock.json")).toBe(true);
    expect(isLockfile("bun.lockb")).toBe(true);
    expect(isLockfile("rust\\Cargo.lock")).toBe(true);
    expect(isLockfile("go.sum")).toBe(true);
    expect(isLockfile("src/lock.ts")).toBe(false);
  });

  it("splits a patch per file in order, or by header when counts differ", () => {
    const a = chunk("src/a.ts", "+a");
    const b = chunk("src/b c.ts", "+b");
    expect(splitPatch(a + b, [file("src/a.ts"), file("src/b c.ts")])).toEqual([a, b]);
    expect(splitPatch(b, [file("src/a.ts"), file("src/b c.ts")])).toEqual(["", b]);
    expect(splitPatch("", [file("x")])).toEqual([""]);
  });

  it("inlines, truncates, and withholds files, and keeps secrets out of diff.patch", () => {
    const big = `+${"x".repeat(MAX_FILE_DIFF + 10)}`;
    const files = [
      file("src/a.ts"),
      file("src/big.ts"),
      file(".env", { status: "added" }),
      file("assets/logo.png", { binary: true, additions: 0, deletions: 0 }),
      file("pnpm-lock.yaml"),
    ];
    const patch = [
      chunk("src/a.ts", "+a"),
      chunk("src/big.ts", big),
      chunk(".env", "+SECRET=1"),
      "diff --git a/assets/logo.png b/assets/logo.png\nBinary files a/assets/logo.png and b/assets/logo.png differ\n",
      chunk("pnpm-lock.yaml", "+lock"),
    ].join("");
    const shaped = shapeDiff({ patch, files });
    expect(shaped.files.map((f) => [f.path, f.inPrompt])).toEqual([
      ["src/a.ts", "inline"],
      ["src/big.ts", "truncated"],
      [".env", "withheld"],
      ["assets/logo.png", "withheld"],
      ["pnpm-lock.yaml", "withheld"],
    ]);
    expect(shaped.promptDiff).toContain("+a");
    expect(shaped.promptDiff).toContain(`diff of src/big.ts cut at ${MAX_FILE_DIFF} characters`);
    expect(shaped.promptDiff).not.toContain("SECRET=1");
    expect(shaped.promptDiff).not.toContain("+lock");
    expect(shaped.promptDiff).toContain(
      "[diff of .env withheld from the prompt: secret-like path]",
    );
    expect(shaped.patch).not.toContain("SECRET=1");
    expect(shaped.patch).toContain("+lock");
    expect(shaped.patch).toContain("Binary files");
  });

  it("stops inlining at the total cap", () => {
    const body = `+${"y".repeat(MAX_FILE_DIFF - 200)}`;
    const count = Math.ceil(MAX_INLINE_DIFF / MAX_FILE_DIFF) + 2;
    const files = Array.from({ length: count }, (_, i) => file(`src/f${i}.ts`));
    const patch = files.map((f) => chunk(f.path, body)).join("");
    const shaped = shapeDiff({ patch, files });
    expect(shaped.files[0]?.inPrompt).toBe("inline");
    expect(shaped.files.at(-1)?.inPrompt).toBe("truncated");
    expect(shaped.promptDiff.length).toBeLessThan(MAX_INLINE_DIFF + 2_000);
    expect(shaped.promptDiff).toContain("the prompt diff limit was reached");
  });
});

describe("buildReviewBundle", () => {
  const report: CiReport = {
    schemaVersion: 1,
    taskId: "T-0001",
    incrementId: "I1",
    attempt: 2,
    headSha: "head",
    commandsResolvedFrom: "base",
    checks: [
      { name: "commit", status: "passed", durationMs: 1, outputTail: "" },
      {
        name: "test",
        status: "passed",
        command: "npm test",
        durationMs: 5,
        outputTail: `${"z".repeat(3000)}END`,
      },
    ],
    passed: true,
  };

  it("keeps only check names, commands, and the test tail", () => {
    const ci = bundleCi(report);
    expect(ci).toMatchObject({ unitId: "I1", attempt: 2, passed: true });
    expect(ci.checks).toEqual([
      { name: "commit", status: "passed" },
      { name: "test", status: "passed", command: "npm test" },
    ]);
    expect(ci.testTail.length).toBe(2048);
    expect(ci.testTail.endsWith("END")).toBe(true);
  });

  it("builds a valid bundle with no builder output fields", () => {
    const { bundle, promptDiff, patch } = buildReviewBundle({
      taskId: "T-0001",
      round: 2,
      baseSha: "base",
      headSha: "head",
      branch: "factory/T-0001-x",
      diff: { patch: chunk("src/a.ts", "+a"), files: [file("src/a.ts")] },
      ci: [report],
      changedSinceLastReview: ["src/z.ts", "src/a.ts"],
      ui: { hasUi: false, reason: "no UI in this change", screenshots: "not_applicable" },
    });
    expect(ReviewBundleSchema.parse(bundle)).toEqual(bundle);
    expect(bundle.diffPath).toBe("04-review/round-2/diff.patch");
    expect(bundle.changedSinceLastReview).toEqual(["src/a.ts", "src/z.ts"]);
    expect(promptDiff).toContain("+a");
    expect(patch).toContain("+a");
    expect(Object.keys(bundle).sort()).toEqual(
      [
        "baseSha",
        "branch",
        "changedSinceLastReview",
        "ci",
        "diffPath",
        "files",
        "headSha",
        "round",
        "schemaVersion",
        "taskId",
        "ui",
      ].sort(),
    );
  });

  it("has an empty changedSinceLastReview in round 1", () => {
    const { bundle } = buildReviewBundle({
      taskId: "T-0001",
      round: 1,
      baseSha: "b",
      headSha: "h",
      branch: "x",
      diff: { patch: "", files: [] },
      ci: [],
      changedSinceLastReview: ["src/a.ts"],
      ui: { hasUi: false, reason: "r", screenshots: "not_applicable" },
    });
    expect(bundle.changedSinceLastReview).toEqual([]);
  });
});

describe("detectUi", () => {
  const none = { changedPaths: ["src/api.ts"], criteria: [{ checkedBy: "test" }] };

  it("matches UI extensions, including compound ones", () => {
    expect(isUiPath("views/home.blade.php")).toBe(true);
    expect(isUiPath("src/App.TSX")).toBe(true);
    expect(isUiPath("src/server.php")).toBe(false);
    expect(isUiPath("src/api.ts")).toBe(false);
  });

  it("follows the ui block first", () => {
    expect(detectUi({ ...none, changedPaths: ["a.css"], ui: { enabled: false } }).hasUi).toBe(
      false,
    );
    expect(detectUi({ ...none, ui: { enabled: true } }).hasUi).toBe(true);
    expect(detectUi({ ...none, ui: { start: "npm run dev" } })).toEqual({
      hasUi: true,
      reason: "ui.start is set in brain/factory.json",
    });
  });

  it("uses changed files and screenshot criteria otherwise", () => {
    expect(detectUi(none)).toEqual({ hasUi: false, reason: "no UI in this change" });
    expect(detectUi({ ...none, changedPaths: ["a.css", "b.vue", "c.html", "d.tsx"] })).toEqual({
      hasUi: true,
      reason: "UI files changed: a.css, b.vue, c.html and 1 more",
    });
    expect(detectUi({ ...none, criteria: [{ checkedBy: "screenshot" }] }).hasUi).toBe(true);
  });
});

describe("splitAllowance", () => {
  const config: FactoryConfig = testConfig();
  const reviewers = ["securityReviewer", "uxReviewer", "uiReviewer", "codeReviewer"] as const;
  const caps = reviewers.map((m) => config.machines[m].maxBudgetUsd);
  const sum = caps.reduce((a, b) => a + b, 0);

  it("gives each reviewer its cap when the caps fit", () => {
    const result = splitAllowance(reviewers, config, sum + 1);
    expect(result.ok).toBe(true);
    expect(result.allowances.map((a) => a.allowanceUsd)).toEqual(caps);
  });

  it("splits what is left in proportion to the caps", () => {
    const result = splitAllowance(reviewers, config, 1);
    expect(result.ok).toBe(true);
    const total = result.allowances.reduce((a, b) => a + b.allowanceUsd, 0);
    expect(total).toBeLessThanOrEqual(1);
    expect(total).toBeGreaterThan(0.999);
    for (const [i, a] of result.allowances.entries()) {
      expect(a.allowanceUsd / 1).toBeCloseTo((caps[i] as number) / sum, 5);
    }
  });

  it("fails when a share is under the minimum step budget", () => {
    const result = splitAllowance(reviewers, config, 0.02);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.allowanceUsd).toBeLessThan(0.01);
  });
});

describe("planReviewers", () => {
  const finding = (id: string, severity: Finding["severity"] = "medium"): Finding => ({
    id,
    severity,
    title: id,
    detail: "d",
    scopeChange: false,
  });
  const review = (
    kind: Review["reviewer"],
    round: number,
    headSha: string,
    findings: Finding[] = [],
  ): Review => ({
    schemaVersion: 1,
    taskId: "T-0001",
    reviewer: kind,
    round,
    headSha,
    status: "completed",
    evidence: "diff",
    decidedBy: "model",
    summary: "s",
    findings,
  });
  const base = {
    taskId: "T-0001",
    round: 1,
    headSha: "h1",
    hasUi: true,
    existing: {},
    previous: {},
    changedSinceLastReview: [],
  };
  const actions = (plans: ReturnType<typeof planReviewers>) =>
    Object.fromEntries(plans.map((p) => [p.kind, p.action]));

  it("runs all four in round 1 with a UI", () => {
    expect(actions(planReviewers(base))).toEqual({
      security: "run",
      ux: "run",
      ui: "run",
      code: "run",
    });
  });

  it("skips ux and ui by rule without a UI", () => {
    const plans = planReviewers({ ...base, hasUi: false });
    expect(actions(plans)).toEqual({ security: "run", ux: "skip", ui: "skip", code: "run" });
    const skipped = plans.find((p) => p.kind === "ui");
    if (skipped?.action !== "skip") throw new Error("expected a skip");
    expect(ReviewSchema.parse(skipped.review)).toMatchObject({
      status: "skipped",
      decidedBy: "rule",
      statusReason: "no UI in this change",
      findings: [],
    });
  });

  it("never reruns a valid review with the same round and head", () => {
    const plans = planReviewers({
      ...base,
      existing: { security: review("security", 1, "h1"), code: review("code", 1, "old") },
    });
    expect(actions(plans)).toMatchObject({ security: "reuse", code: "run" });
  });

  it("carries ux and ui forward from round 2 when nothing UI changed", () => {
    const previous = { ux: review("ux", 1, "h1", [finding("UX-1")]), ui: review("ui", 1, "h1") };
    const plans = planReviewers({
      ...base,
      round: 2,
      headSha: "h2",
      previous,
      changedSinceLastReview: ["src/users.js"],
    });
    expect(actions(plans)).toEqual({ security: "run", ux: "carry", ui: "carry", code: "run" });
    const carried = plans.find((p) => p.kind === "ux");
    if (carried?.action !== "carry") throw new Error("expected a carry");
    expect(ReviewSchema.parse(carried.review)).toMatchObject({
      status: "carried_forward",
      carriedFromRound: 1,
      round: 2,
      headSha: "h2",
      findings: [finding("UX-1")],
    });
    expect(carriedReview(carried.review, 3, "h3").carriedFromRound).toBe(1);
  });

  it("reruns ux and ui when a UI file changed or the verdict named their finding", () => {
    const previous = { ux: review("ux", 1, "h1", [finding("UX-1")]), ui: review("ui", 1, "h1") };
    const verdict: Verdict = {
      schemaVersion: 1,
      taskId: "T-0001",
      round: 1,
      headSha: "h1",
      decision: "changes_requested",
      decidedBy: "approver",
      changes: [{ findingId: "UX-1", instruction: "Fix the copy." }],
      waived: [],
      outOfScope: [],
      reasoning: "r",
    };
    const named = planReviewers({
      ...base,
      round: 2,
      headSha: "h2",
      previous,
      previousVerdict: verdict,
    });
    expect(actions(named)).toMatchObject({ ux: "run", ui: "carry" });
    const changed = planReviewers({
      ...base,
      round: 2,
      headSha: "h2",
      previous,
      changedSinceLastReview: ["src/App.tsx"],
    });
    expect(actions(changed)).toMatchObject({ ux: "run", ui: "run" });
  });

  describe("milestone 8 item 17: security and code rerun only when their scope changed", () => {
    const previous = {
      security: review("security", 1, "h1"),
      code: review("code", 1, "h1"),
      ux: review("ux", 1, "h1"),
      ui: review("ui", 1, "h1"),
    };
    const round2 = (changed: string[], previousVerdict?: Verdict) =>
      actions(
        planReviewers({
          ...base,
          round: 2,
          headSha: "h2",
          previous,
          changedSinceLastReview: changed,
          ...(previousVerdict ? { previousVerdict } : {}),
        }),
      );

    it("carries security for a UI-only fix and runs code", () => {
      expect(round2(["src/components/Button.tsx", "src/styles/app.css"])).toEqual({
        security: "carry",
        ux: "run",
        ui: "run",
        code: "run",
      });
    });

    it("carries security and code when only tests and docs changed, but runs one", () => {
      expect(round2(["test/a.test.ts", "README.md"])).toEqual({
        security: "carry",
        ux: "carry",
        ui: "carry",
        code: "run",
      });
    });

    it("runs security for a server, manifest, config, or sensitive file", () => {
      for (const file of ["src/api/users.ts", "package.json", ".env.example", "src/lib/auth.ts"]) {
        expect(round2([file]).security).toBe("run");
      }
    });

    it("runs security when the verdict named a security finding", () => {
      const verdict: Verdict = {
        schemaVersion: 1,
        taskId: "T-0001",
        round: 1,
        headSha: "h1",
        decision: "changes_requested",
        decidedBy: "approver",
        changes: [{ findingId: "SEC-1", instruction: "Fix it." }],
        waived: [],
        outOfScope: [],
        reasoning: "r",
      };
      expect(round2(["src/components/Button.tsx"], verdict).security).toBe("run");
    });

    it("carries everything when nothing changed (the same head)", () => {
      expect(round2([])).toEqual({ security: "carry", ux: "carry", ui: "carry", code: "carry" });
    });

    it("still runs security and code in round 1", () => {
      expect(actions(planReviewers({ ...base, previous }))).toMatchObject({
        security: "run",
        code: "run",
      });
    });
  });

  it("runs a reviewer whose previous review was skipped once a UI appears", () => {
    const skipped: Review = {
      ...review("ui", 1, "h1"),
      status: "skipped",
      decidedBy: "rule",
      statusReason: "no UI in this change",
    };
    const plans = planReviewers({ ...base, round: 2, headSha: "h2", previous: { ui: skipped } });
    expect(actions(plans)).toMatchObject({ ui: "run", ux: "run" });
  });
});
