import path from "node:path";
import { type FailureRecord, FailureRecordSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { fakeToolCalls } from "../../adapters/src/index.js";
import {
  FAILURES_FILE,
  OUTSIDE_PATH,
  refusalAllowedNow,
  scrubRefusedCall,
  WORKTREE_TOKEN,
  withRecheckedCode,
} from "../src/index.js";
import {
  analysis,
  buildStep,
  type Harness,
  makeHarness,
  normalized,
  passingFiles,
  point,
  ref,
  simpleHandlers,
  spec,
  startTask,
} from "./helpers.js";

/** Milestone 8 item 34: failures caused by the factory itself. */

async function records(h: Harness, id: string): Promise<FailureRecord[]> {
  const text = (await h.runLog.readText(ref(h, id), FAILURES_FILE)) ?? "";
  return text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .map((l) => FailureRecordSchema.parse(JSON.parse(l)));
}

const denied = (call: {
  tool: string;
  input: string;
}): Pick<FailureRecord, "kind" | "call" | "code"> => ({
  kind: "tool_denied",
  call,
});

describe("refused calls kept and checked again", () => {
  const worktree = path.join(path.sep === "\\" ? "C:\\" : "/", "data", "worktrees", "T-0001");

  it("scrubs the worktree, other absolute paths, and secret values", () => {
    const kept = scrubRefusedCall(
      "Bash",
      {
        command: `cat ${path.join(worktree, "src", "a.ts")} /etc/passwd sk-secret-value`,
      },
      { worktree, secrets: ["sk-secret-value"] },
    );
    expect(kept?.tool).toBe("Bash");
    const input = JSON.parse(kept?.input ?? "{}") as { command: string };
    expect(input.command).toContain(WORKTREE_TOKEN);
    expect(input.command).toContain(OUTSIDE_PATH);
    expect(input.command).toContain("***");
    expect(input.command).not.toContain("passwd");
    expect(input.command).not.toContain("sk-secret-value");
    expect(scrubRefusedCall("Write", { file_path: "x" }, { worktree })).toBeUndefined();
    expect(scrubRefusedCall("Bash", "ls", { worktree })).toBeUndefined();
    expect(scrubRefusedCall("Bash", { command: "x".repeat(3000) }, { worktree })).toBeUndefined();
  });

  it("finds refusals the current rules allow, and keeps those they still refuse", () => {
    const allowedNow = [
      { tool: "Bash", input: JSON.stringify({ command: 'rg "process\\.env\\.[A-Z_]+" src' }) },
      { tool: "Bash", input: JSON.stringify({ command: "PORT=4310 npm run dev" }) },
      { tool: "Glob", input: JSON.stringify({ pattern: "**/*.json" }) },
    ];
    for (const call of allowedNow) {
      expect(refusalAllowedNow(denied(call)), call.input).toBe(true);
      expect(withRecheckedCode({ ...denied(call) }).code).toBe("refusal_now_allowed");
    }
    const stillRefused = [
      { tool: "Bash", input: JSON.stringify({ command: `cat ${OUTSIDE_PATH}` }) },
      { tool: "Bash", input: JSON.stringify({ command: "npx vitest run a.test.ts" }) },
      { tool: "Bash", input: JSON.stringify({ command: "PORT=3000 curl https://x.test" }) },
      { tool: "Glob", input: JSON.stringify({ pattern: "{..,src}/*.json" }) },
      { tool: "Bash", input: "not json" },
    ];
    for (const call of stillRefused) {
      expect(refusalAllowedNow(denied(call)), call.input).toBe(false);
      expect(withRecheckedCode({ ...denied(call) }).code).toBeUndefined();
    }
    expect(refusalAllowedNow({ kind: "step_failed", call: allowedNow[0] })).toBe(false);
    expect(withRecheckedCode({ ...denied(allowedNow[0] as never), code: "x" }).code).toBe("x");
  });
});

describe("factory defect records (handlers, fake engine)", { timeout: 180_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("keeps the refused call of a tool_denied record, scrubbed", async () => {
    h = await makeHarness({
      handlers: simpleHandlers(async (req) => {
        await fakeToolCalls(req, [
          { tool: "Bash", input: { command: `cat ${path.join(req.cwd, "..", "other")}` } },
        ]);
        return buildStep(passingFiles(1))(req, 0);
      }),
      failures: true,
    });
    const { id } = await startTask(h, "Add a greeting helper");
    const [record] = await records(h, id);
    expect(record?.kind).toBe("tool_denied");
    expect(record?.class).toBe("guidance");
    expect(record?.call?.tool).toBe("Bash");
    expect(record?.call?.input).toContain(OUTSIDE_PATH);
    expect(record?.call?.input).not.toContain(h.home);
    // The rules still refuse it, so it stays guidance on read.
    expect(record ? withRecheckedCode(record).code : "none").toBeUndefined();
  });

  it("a step cut by the budget while it ran is a factory defect with its code", async () => {
    h = await makeHarness({
      handlers: {
        normalizer: () => normalized(),
        "supervisor:analyze": () => ({
          structuredOutput: analysis([
            point("P1", { source: { kind: "user", quote: "greeting" } }),
          ]),
        }),
        "supervisor:plan": () => ({ structuredOutput: spec(1) }),
        builder: () => ({
          outcome: "budget_exceeded",
          cause: "unknown",
          structuredOutput: undefined,
          errors: ["the step budget was exhausted"],
          costUsd: 0.2,
        }),
      },
      failures: true,
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    const found = await records(h, id);
    expect(found.map((r) => [r.kind, r.code, r.class, r.classRule])).toContainEqual([
      "limit",
      "budget_cut",
      "factory_defect",
      "F1",
    ]);
    expect(
      h.notifier.notices.some((n) => n.level === "warn" && n.message.startsWith("Factory defect ")),
    ).toBe(true);
  });

  it("a step that lost a valid result is a factory defect, with its cost", async () => {
    h = await makeHarness({
      handlers: {
        normalizer: () => normalized(),
        "supervisor:analyze": () => ({
          outcome: "error",
          cause: "transient",
          structuredOutput: undefined,
          errors: ["the session ended after its result"],
          validResultSeen: true,
          costUsd: 0.3,
        }),
      },
      failures: true,
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    const failed = (await records(h, id)).find((r) => r.kind === "step_failed");
    expect(failed).toMatchObject({
      code: "kept_result_rejected",
      class: "factory_defect",
      classRule: "F1",
    });
    expect(failed?.costUsd).toBeGreaterThan(0);
  });
});
