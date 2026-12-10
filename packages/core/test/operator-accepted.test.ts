import { describe, expect, it } from "vitest";
import { OPERATOR_INSTRUCTIONS_PATH, parseOperatorInstructions } from "../src/audit.js";
import type { Finding, Review } from "../src/review.js";
import {
  acceptedInRound,
  acceptedRecordFor,
  acceptRefusal,
  applyAcceptedToVerdict,
  everyChangeAccepted,
  hasOperatorAcceptedFindings,
  OPERATOR_ACCEPTED_PATH,
  type OperatorAcceptedFinding,
  parseOperatorAccepted,
  readOperatorAccepted,
  type Verdict,
} from "../src/verdict.js";

/** Milestone 8 design items 3, 4, and 14. */

const record = (over: Partial<OperatorAcceptedFinding> = {}): OperatorAcceptedFinding => ({
  findingId: "CODE-1",
  reason: "Intended.",
  acceptedAt: "2026-12-09T10:00:00.000Z",
  acceptedBy: "operator",
  round: 1,
  headSha: "abc",
  reviewer: "code",
  severity: "high",
  title: "Odd name",
  file: "src/a.ts",
  category: "naming",
  ...over,
});

const finding = (over: Partial<Finding> = {}): Finding => ({
  id: "CODE-1",
  severity: "high",
  title: "Odd name",
  detail: "d",
  file: "src/a.ts",
  scopeChange: false,
  ...over,
});

const review = (reviewer: Review["reviewer"], findings: Finding[]): Review => ({
  schemaVersion: 1,
  taskId: "T-0001",
  reviewer,
  round: 2,
  headSha: "def",
  status: "completed",
  evidence: "diff",
  decidedBy: "model",
  summary: "s",
  findings,
});

const verdict = (changes: Verdict["changes"]): Verdict => ({
  schemaVersion: 1,
  taskId: "T-0001",
  round: 1,
  headSha: "abc",
  decision: "changes_requested",
  decidedBy: "approver",
  changes,
  waived: [],
  outOfScope: [],
  reasoning: "Open findings.",
});

describe("acceptedRecordFor", () => {
  it("matches the same id in the round it was accepted in", () => {
    expect(acceptedRecordFor(finding({ title: "Other" }), "code", 1, [record()])).toBeDefined();
    expect(acceptedRecordFor(finding({ id: "CODE-2" }), "code", 1, [record()])).toBeUndefined();
  });

  it("matches a later finding with the same reviewer, file, and category or title", () => {
    const later = finding({ id: "CODE-4", title: "Odd  NAME " });
    expect(acceptedRecordFor(later, "code", 2, [record({ category: undefined })])).toBeDefined();
    expect(
      acceptedRecordFor(finding({ id: "CODE-4", title: "x", category: "naming" }), "code", 2, [
        record(),
      ]),
    ).toBeDefined();
    expect(acceptedRecordFor(later, "security", 2, [record()])).toBeUndefined();
    expect(
      acceptedRecordFor(finding({ id: "CODE-4", file: "src/b.ts" }), "code", 2, [record()]),
    ).toBeUndefined();
    expect(
      acceptedRecordFor(finding({ id: "CODE-4", title: "x" }), "code", 2, [record()]),
    ).toBeUndefined();
    // An id of a later round is not the same finding by id alone.
    expect(acceptedRecordFor(finding({ title: "x" }), "code", 2, [record()])).toBeUndefined();
  });
});

describe("acceptedInRound", () => {
  it("never closes a critical security finding, even a matching one", () => {
    const records = [record({ reviewer: "security", findingId: "SEC-1", severity: "high" })];
    const reviews = [
      review("security", [finding({ id: "SEC-2", severity: "critical" })]),
      review("security", [finding({ id: "SEC-3", severity: "high" })]),
    ];
    const accepted = acceptedInRound(reviews, 2, records);
    expect([...accepted.keys()]).toEqual(["SEC-3"]);
  });
});

describe("acceptRefusal", () => {
  it("refuses only a critical security finding and points at reject", () => {
    expect(acceptRefusal({ severity: "critical" }, "security")).toContain("apptoria reject");
    expect(acceptRefusal({ severity: "high" }, "security")).toBeUndefined();
    expect(acceptRefusal({ severity: "critical" }, "code")).toBeUndefined();
  });
});

describe("applyAcceptedToVerdict", () => {
  it("removes accepted changes and keeps the rest", () => {
    const v = verdict([
      { findingId: "CODE-1", instruction: "a" },
      { findingId: "SEC-1", instruction: "b" },
    ]);
    const out = applyAcceptedToVerdict(v, new Set(["CODE-1"]));
    expect(out.decision).toBe("changes_requested");
    expect(out.changes).toEqual([{ findingId: "SEC-1", instruction: "b" }]);
    expect(out.reasoning).toContain("CODE-1");
  });

  it("approves by rule when no change remains", () => {
    const out = applyAcceptedToVerdict(
      verdict([{ findingId: "CODE-1", instruction: "a" }]),
      new Map([["CODE-1", record()]]),
    );
    expect(out).toMatchObject({ decision: "approve", decidedBy: "rule", changes: [] });
    expect(out.reasoning).toMatch(/^Open findings\.\nAccepted by the Operator.*Decided by rule\.$/);
  });

  it("returns the verdict itself when nothing applies", () => {
    const v = verdict([{ instruction: "Operator change" }]);
    expect(applyAcceptedToVerdict(v, new Set(["CODE-1"]))).toBe(v);
    const approved: Verdict = { ...v, decision: "approve", changes: [] };
    expect(applyAcceptedToVerdict(approved, new Set(["CODE-1"]))).toBe(approved);
  });

  it("everyChangeAccepted needs every change to cite an accepted finding", () => {
    const ids = new Set(["CODE-1"]);
    expect(everyChangeAccepted(verdict([{ findingId: "CODE-1", instruction: "a" }]), ids)).toBe(
      true,
    );
    expect(
      everyChangeAccepted(
        verdict([{ findingId: "CODE-1", instruction: "a" }, { instruction: "Operator change" }]),
        ids,
      ),
    ).toBe(false);
    expect(everyChangeAccepted({ decision: "approve", changes: [] }, ids)).toBe(false);
  });
});

describe("reading the records (for the risk gate, item 14)", () => {
  it("parses the file and treats a bad one as empty", async () => {
    expect(parseOperatorAccepted([record()])).toHaveLength(1);
    expect(parseOperatorAccepted({ not: "an array" })).toEqual([]);
    expect(parseOperatorAccepted(undefined)).toEqual([]);
    const files: Record<string, unknown> = { [OPERATOR_ACCEPTED_PATH]: [record()] };
    const runLog = { readJson: async (_ref: unknown, path: string) => files[path] };
    const ref = { tenantId: "local", taskId: "T-0001" };
    expect(await readOperatorAccepted(runLog, ref)).toHaveLength(1);
    expect(await hasOperatorAcceptedFindings(runLog, ref)).toBe(true);
    const empty = { readJson: async () => undefined };
    expect(await hasOperatorAcceptedFindings(empty, ref)).toBe(false);
    const failing = {
      readJson: async () => {
        throw new Error("unreadable");
      },
    };
    expect(await readOperatorAccepted(failing, ref)).toEqual([]);
  });
});

describe("parseOperatorInstructions (item 3)", () => {
  it("returns every instruction oldest first and skips torn lines", () => {
    const line = (at: string, text: string) =>
      JSON.stringify({ schemaVersion: 1, at, by: "operator", text, afterVerdict: 1 });
    const text = [
      line("2026-12-02T10:00:00.000Z", "second"),
      "{torn",
      line("2026-12-01T10:00:00.000Z", "first"),
      "",
    ].join("\n");
    expect(parseOperatorInstructions(text).map((i) => i.text)).toEqual(["first", "second"]);
    expect(parseOperatorInstructions(undefined)).toEqual([]);
    expect(OPERATOR_INSTRUCTIONS_PATH).toBe("operator-instructions.jsonl");
  });
});
