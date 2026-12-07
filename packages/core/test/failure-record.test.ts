import { describe, expect, it } from "vitest";
import {
  classifyFailureRecord,
  type FailureHistory,
  type FailureRecord,
  FailureRecordSchema,
  failureKey,
  failureSignature,
  failureWorthLearning,
  NO_FAILURE_HISTORY,
  replaceAbsolutePaths,
  scrubFailureText,
} from "../src/failure-record.js";

type Input = Pick<FailureRecord, "kind" | "cause" | "result" | "denied">;
const rec = (over: Partial<Input> = {}): Input => ({ kind: "step_failed", denied: [], ...over });
const hist = (over: Partial<FailureHistory> = {}): FailureHistory => ({
  ...NO_FAILURE_HISTORY,
  ...over,
});
const deny = (ruleId: string, tool = "Bash") => [{ tool, ruleId, count: 1 }];

describe("classifyFailureRecord (K1)", () => {
  const cases: { name: string; input: Input; history?: Partial<FailureHistory>; rule: string }[] = [
    { name: "engine permission", input: rec({ denied: deny("engine_permission") }), rule: "D1" },
    { name: "engine config", input: rec({ cause: "engine_config" }), rule: "D2" },
    { name: "tool refused", input: rec({ cause: "tool_refused" }), rule: "D3" },
    {
      name: "guard internal error",
      input: rec({ kind: "tool_denied", denied: deny("internal_error") }),
      rule: "D4",
    },
    { name: "leak blocked", input: rec({ kind: "leak_blocked" }), rule: "D5" },
    { name: "crash limit", input: rec({ kind: "crash_limit" }), rule: "D6" },
    { name: "unknown cause", input: rec({ cause: "unknown" }), rule: "D7" },
    {
      name: "model output in three tasks",
      input: rec({ cause: "model_output" }),
      history: { tasksWithSignature: 3, recordsInProduct: 3 },
      rule: "D8",
    },
    {
      name: "guidance that did not help",
      input: rec({ kind: "tool_denied", denied: deny("B13") }),
      history: { lessonExists: true, recordsAfterLesson: 3 },
      rule: "D9",
    },
    { name: "auth", input: rec({ cause: "auth" }), rule: "E1" },
    { name: "billing", input: rec({ cause: "billing" }), rule: "E1" },
    { name: "transient", input: rec({ cause: "transient" }), rule: "E2" },
    { name: "limit", input: rec({ kind: "limit" }), rule: "E3" },
    { name: "merge refused", input: rec({ kind: "merge_refused" }), rule: "E3" },
    { name: "guard rule B", input: rec({ kind: "tool_denied", denied: deny("B13") }), rule: "G1" },
    { name: "guard rule G", input: rec({ kind: "tool_denied", denied: deny("G2") }), rule: "G1" },
    {
      name: "guard rule MCP",
      input: rec({ kind: "tool_denied", denied: deny("MCP3", "mcp__brain__brain_read") }),
      rule: "G1",
    },
    { name: "verify failed", input: rec({ kind: "verify_failed" }), rule: "G2" },
    { name: "changes requested", input: rec({ kind: "changes_requested" }), rule: "G3" },
    { name: "operator rejected", input: rec({ kind: "operator_rejected" }), rule: "G3" },
    { name: "max turns", input: rec({ result: "max_turns" }), rule: "G4" },
    {
      name: "model output twice in a product",
      input: rec({ cause: "model_output" }),
      history: { recordsInProduct: 2 },
      rule: "G5",
    },
    { name: "model output once", input: rec({ cause: "model_output" }), rule: "N1" },
    { name: "a refusal with no rule", input: rec({ kind: "tool_denied" }), rule: "N1" },
  ];
  for (const c of cases) {
    it(`${c.name} is ${c.rule}`, () => {
      expect(classifyFailureRecord(c.input, hist(c.history)).rule).toBe(c.rule);
    });
  }

  it("maps rules to classes", () => {
    expect(classifyFailureRecord(rec({ cause: "tool_refused" })).class).toBe("defect");
    expect(classifyFailureRecord(rec({ cause: "transient" })).class).toBe("environment");
    expect(classifyFailureRecord(rec({ kind: "verify_failed" })).class).toBe("guidance");
    expect(classifyFailureRecord(rec({ cause: "model_output" })).class).toBe("none");
  });

  it("applies the first matching row", () => {
    expect(
      classifyFailureRecord(rec({ cause: "tool_refused", denied: deny("engine_permission") })).rule,
    ).toBe("D1");
    // model_output: N1 once, G5 twice in a product, D8 in three tasks.
    const mo = rec({ cause: "model_output" });
    expect(classifyFailureRecord(mo, hist()).rule).toBe("N1");
    expect(
      classifyFailureRecord(mo, hist({ recordsInProduct: 2, tasksWithSignature: 2 })).rule,
    ).toBe("G5");
    expect(
      classifyFailureRecord(mo, hist({ recordsInProduct: 3, tasksWithSignature: 3 })).rule,
    ).toBe("D8");
    // A guidance signature with a lesson and three later records is D9, before G1.
    const g = rec({ kind: "tool_denied", denied: deny("B13") });
    expect(classifyFailureRecord(g, hist({ lessonExists: true, recordsAfterLesson: 2 })).rule).toBe(
      "G1",
    );
    expect(classifyFailureRecord(g, hist({ lessonExists: true, recordsAfterLesson: 3 })).rule).toBe(
      "D9",
    );
    // A transient failure is environment even with max_turns.
    expect(classifyFailureRecord(rec({ cause: "transient", result: "max_turns" })).rule).toBe("E2");
  });

  it("honors defectRepeatTasks", () => {
    const mo = rec({ cause: "model_output" });
    const h = hist({ tasksWithSignature: 3, recordsInProduct: 3 });
    expect(classifyFailureRecord(mo, h, { defectRepeatTasks: 4 }).rule).toBe("G5");
  });
});

describe("failureSignature (K2)", () => {
  const base = {
    kind: "tool_denied" as const,
    machine: "builder",
    step: "build",
    tool: "Bash",
    ruleId: "B13",
  };

  it("is equal for the same refusal in two tasks with other paths, ids, and counts", () => {
    const a = failureSignature({
      ...base,
      reason:
        "Command npx vitest is not allowed in /home/u/.apptoria/worktrees/T-0001/src (3 times)",
    });
    const b = failureSignature({
      ...base,
      reason: "Command npx vitest is not allowed in /srv/data/worktrees/T-0042/src (17 times)",
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{16}$/);
  });

  it("is equal for Windows and POSIX paths", () => {
    const a = failureSignature({
      ...base,
      reason:
        "Write outside the worktree: C:\\Users\\op\\apptoria\\.apptoria\\worktrees\\T-0003\\x.ts",
    });
    const b = failureSignature({
      ...base,
      reason: "Write outside the worktree: /home/op/apptoria/.apptoria/worktrees/T-0009/x.ts",
    });
    expect(a).toBe(b);
  });

  it("differs for another rule, tool, machine, step, kind, or cause", () => {
    const s = failureSignature({ ...base, reason: "r" });
    expect(failureSignature({ ...base, ruleId: "B12", reason: "r" })).not.toBe(s);
    expect(failureSignature({ ...base, tool: "Write", reason: "r" })).not.toBe(s);
    expect(failureSignature({ ...base, machine: "codeReviewer", reason: "r" })).not.toBe(s);
    expect(failureSignature({ ...base, step: "review", reason: "r" })).not.toBe(s);
    expect(failureSignature({ ...base, kind: "step_failed", reason: "r" })).not.toBe(s);
    expect(failureSignature({ ...base, cause: "model_output", reason: "r" })).not.toBe(s);
  });

  it("replaces given roots and other absolute paths with <root>", () => {
    expect(replaceAbsolutePaths("at /data/home/runs/T-0001/x.json", ["/data/home"])).toBe(
      "at <root>/runs/T-0001/x.json",
    );
    expect(replaceAbsolutePaths('read "/etc/passwd" now')).toBe('read "<root>" now');
    expect(replaceAbsolutePaths("relative src/a.ts stays")).toBe("relative src/a.ts stays");
    expect(failureKey("Took 1234 ms on D:\\work\\.apptoria\\tmp\\x")).toBe(
      "Took ms on <root>/tmp/x",
    );
  });
});

describe("scrubFailureText", () => {
  it("masks secrets, replaces paths, keeps one line of at most 300 characters", () => {
    const secret = "sk-ant-api03-abcdefghijklmnop";
    const text = scrubFailureText(
      `Failed with key ${secret}\nin /home/op/.apptoria/worktrees/T-0001/src/a.ts ${"x".repeat(400)}`,
      { secrets: [secret] },
    );
    expect(text).not.toContain(secret);
    expect(text).not.toContain("/home/op");
    expect(text).not.toContain("\n");
    expect(text.length).toBeLessThanOrEqual(300);
    expect(text).toContain("<root>/src/a.ts");
  });
});

describe("FailureRecordSchema and failureWorthLearning", () => {
  const record: FailureRecord = {
    schemaVersion: 1,
    id: "T-0001#1",
    taskId: "T-0001",
    tenantId: "local",
    projectId: "shop",
    at: "2026-12-07T05:10:56.873Z",
    kind: "tool_denied",
    machine: "builder",
    step: "build",
    denied: [{ tool: "Bash", ruleId: "B13", count: 2 }],
    summary: "Command npx vitest is not allowed",
    signature: "4f9c21ab4f9c21ab",
    class: "guidance",
    classRule: "G1",
  };

  it("accepts a record and rejects a long summary or an unknown key", () => {
    expect(FailureRecordSchema.parse(record)).toEqual(record);
    expect(FailureRecordSchema.safeParse({ ...record, summary: "x".repeat(301) }).success).toBe(
      false,
    );
    expect(FailureRecordSchema.safeParse({ ...record, extra: 1 }).success).toBe(false);
    expect(FailureRecordSchema.safeParse({ ...record, kind: "other" }).success).toBe(false);
  });

  it("learns repeats, failed steps, and corrections only", () => {
    const opts = { recordsInProduct: 1, stepFailed: false, guidanceRepeat: 2 };
    expect(failureWorthLearning(record, opts)).toBe(false);
    expect(failureWorthLearning(record, { ...opts, recordsInProduct: 2 })).toBe(true);
    expect(failureWorthLearning(record, { ...opts, stepFailed: true })).toBe(true);
    expect(failureWorthLearning({ kind: "changes_requested", class: "guidance" }, opts)).toBe(true);
    expect(failureWorthLearning({ kind: "operator_rejected", class: "guidance" }, opts)).toBe(true);
    expect(
      failureWorthLearning(
        { kind: "tool_denied", class: "defect" },
        { ...opts, recordsInProduct: 9 },
      ),
    ).toBe(false);
  });
});
