import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { failureSignature, MAX_FAILURE_SUMMARY, scrubFailureText } from "@apptoria/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { builderPolicy, evaluateToolCall, reviewerPolicy } from "../src/index.js";

// K3 (milestone 5 design 5.4 and 15): failure summaries and signatures built from the reason
// texts the guard really produces.

let base: string;
let worktrees: string;
const SECRET = "sk-test-0123456789abcdefghij";

function worktree(taskId: string): string {
  return path.join(worktrees, taskId);
}

beforeAll(() => {
  base = realpathSync.native(mkdtempSync(path.join(tmpdir(), "apptoria-hooks-scrub-")));
  worktrees = path.join(base, ".apptoria", "worktrees");
  for (const id of ["T-0001", "T-0002"]) {
    for (const dir of ["src", "brain/decisions", ".git"]) {
      mkdirSync(path.join(worktree(id), dir), { recursive: true });
    }
    writeFileSync(path.join(worktree(id), "package.json"), "{}");
  }
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

type Call = { tool: string; input: Record<string, unknown> };

/** Calls that are denied with an absolute path of the task worktree or outside it in the reason. */
function calls(taskId: string): Call[] {
  const wt = worktree(taskId);
  return [
    { tool: "Write", input: { file_path: path.join(wt, "brain", "lessons", "x.md"), content: "" } },
    { tool: "Write", input: { file_path: path.join(wt, ".git", "config"), content: "" } },
    { tool: "Write", input: { file_path: path.join(base, "elsewhere.txt"), content: "" } },
    { tool: "Read", input: { file_path: path.join(base, "other", `${SECRET}.txt`) } },
    { tool: "Edit", input: { file_path: path.join(wt, ".env"), old_string: "", new_string: "" } },
    { tool: "Bash", input: { command: `cat ${path.join(base, "outside.txt")}` } },
    { tool: "Bash", input: { command: `echo hi > ${path.join(base, "out.txt")}` } },
    { tool: "Bash", input: { command: `rm -rf ${path.join(wt, "brain")}` } },
    { tool: "Bash", input: { command: "npx create-next-app" } },
    { tool: "Bash", input: { command: "git push origin main" } },
  ];
}

function denials(taskId: string, kind: "builder" | "reviewer") {
  const wt = worktree(taskId);
  const policy =
    kind === "builder" ? builderPolicy({ worktree: wt }) : reviewerPolicy({ worktree: wt });
  return calls(taskId).map((call) => {
    const decision = evaluateToolCall(policy, { ...call, cwd: wt });
    if (decision.decision !== "deny") throw new Error(`${call.tool} was allowed`);
    return { tool: call.tool, ruleId: decision.ruleId, reason: decision.reason };
  });
}

const ABSOLUTE = /(^|[\s"'`=(])(?:[A-Za-z]:)?\/(?!>)[A-Za-z0-9._-]/;

describe("failure summaries from guard reasons (K3)", () => {
  it.each(["builder", "reviewer"] as const)(
    "the %s guard's reasons scrub to safe summaries",
    (kind) => {
      const found = denials("T-0001", kind);
      expect(found.some((d) => d.reason.includes(base))).toBe(true);
      for (const d of found) {
        const summary = scrubFailureText(
          `${d.tool} refused by ${d.ruleId}: ${d.reason} ${"x".repeat(300)}`,
          {
            secrets: [SECRET],
            roots: [worktrees, path.join(base, ".apptoria")],
          },
        );
        expect(summary).not.toContain(SECRET);
        expect(summary).not.toContain(base);
        expect(summary).not.toMatch(ABSOLUTE);
        expect(summary).not.toContain("\n");
        expect(summary.length).toBeLessThanOrEqual(MAX_FAILURE_SUMMARY);
      }
    },
  );

  it("the same refusal in two task worktrees has one signature", () => {
    const first = denials("T-0001", "builder");
    const second = denials("T-0002", "builder");
    const roots = [worktrees, path.join(base, ".apptoria")];
    first.forEach((d, i) => {
      const other = second[i];
      if (!other) throw new Error("missing denial");
      expect(other.ruleId).toBe(d.ruleId);
      const sig = (x: typeof d) =>
        failureSignature({
          kind: "tool_denied",
          machine: "builder",
          step: "build",
          tool: x.tool,
          ruleId: x.ruleId,
          reason: x.reason,
          roots,
        });
      expect(sig(other)).toBe(sig(d));
    });
  });

  it("a Windows reason and a POSIX reason give the same signature", () => {
    const posix =
      "/home/op/apptoria/.apptoria/worktrees/T-0001/brain/x.md is under brain/, which only the brain writer may change";
    const windows =
      "C:\\Users\\Op\\apptoria\\.apptoria\\worktrees\\T-0002\\brain\\x.md is under brain/, which only the brain writer may change";
    const sig = (reason: string) =>
      failureSignature({
        kind: "tool_denied",
        machine: "builder",
        tool: "Write",
        ruleId: "B3",
        reason,
      });
    expect(sig(windows)).toBe(sig(posix));
    expect(scrubFailureText(windows)).toBe(
      "<root>/brain/x.md is under brain/, which only the brain writer may change",
    );
  });
});
