import { type AgentRunRequest, StepMetaSchema, VerdictSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  builderOutput,
  changesRequested,
  FIXED_FLAW_FILES,
  finding,
  fixBuilder,
  git,
  type Harness,
  makeHarness,
  plantedFlawBuilder,
  readJson,
  reviewerReply,
  simpleHandlers,
  startTask,
  stateSequence,
} from "./helpers.js";

const MARKER = "BUILDER-TRANSCRIPT-MARKER";
const INSTRUCTION = "Use a parameterized query in src/users.js line 2.";

function systemText(req: AgentRunRequest): string {
  const sp = req.systemPrompt;
  return sp.kind === "custom" ? sp.text : (sp.append ?? "");
}

describe("Done scenario: planted flaw (milestone 2 design 9 test 1)", { timeout: 120_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("finds the flaw, fixes it in round 1, approves by rule in round 2, and waits at human_review", async () => {
    const sqlFinding = finding("security", 1, "critical", {
      title: "SQL built by string concatenation",
      detail: "findUserQuery puts the name into the SQL text.",
      file: "src/users.js",
      line: 2,
      category: "injection",
    });
    h = await makeHarness({
      handlers: {
        ...simpleHandlers([
          plantedFlawBuilder({
            ...builderOutput,
            summary: `Done ${MARKER}`,
            notes: `Notes ${MARKER}`,
          }),
          fixBuilder(FIXED_FLAW_FILES),
        ]),
        securityReviewer: [() => reviewerReply([sqlFinding]), () => reviewerReply()],
        approver: () => changesRequested([{ findingId: "SEC-1", instruction: INSTRUCTION }]),
      },
    });
    const { id, record } = await startTask(h, "Add a user lookup");

    expect(await stateSequence(h, id)).toEqual([
      "queued",
      "analyzing",
      "plan_ready",
      "building",
      "verifying",
      "reviewing",
      "approving",
      "building",
      "verifying",
      "reviewing",
      "approving",
      "risk",
      "human_review",
    ]);
    const run = (await readJson(h, id, "run.json")) as {
      workspace: { path: string; branch: string };
      reviewRound?: number;
      fixRound?: number;
    };
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(/^Risk (medium|high): /);
    expect((await h.store.events(h.env.tenantId, id)).map((e) => e.note)).toContain(
      `Approved in round 2. Classifying risk. Branch ${run.workspace.branch}`,
    );
    expect(run.reviewRound).toBe(2);
    expect(run.fixRound).toBeUndefined();

    const v1 = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.json"));
    expect(v1).toMatchObject({
      round: 1,
      decision: "changes_requested",
      decidedBy: "approver",
      changes: [{ findingId: "SEC-1", instruction: INSTRUCTION }],
    });
    const v2 = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-2.json"));
    expect(v2).toMatchObject({ round: 2, decision: "approve", decidedBy: "rule" });
    expect(await readJson(h, id, "05-approve/round-1/scope-ruling.json")).toMatchObject({
      rulings: [],
    });
    expect(await readJson(h, id, "05-approve/round-1/meta.json")).toBeDefined();
    expect(await readJson(h, id, "05-approve/round-2/meta.json")).toBeUndefined();

    const approverRequests = h.runner.requests.filter((r) => r.machine === "approver");
    expect(approverRequests).toHaveLength(1);

    // Builder call 2 is the fix unit R1 and carries the finding and the instruction.
    const builders = h.runner.requests.filter((r) => r.machine === "builder");
    expect(builders).toHaveLength(2);
    expect(builders[1]?.prompt).toContain("SEC-1");
    expect(builders[1]?.prompt).toContain(INSTRUCTION);
    const fixMeta = StepMetaSchema.parse(await readJson(h, id, "02-build/R1-a1/meta.json"));
    expect(fixMeta.incrementId).toBe("R1");
    expect(await readJson(h, id, "02-build/R1-a1/build-report.json")).toBeDefined();
    expect(await readJson(h, id, "02-build/R1-a1/input.json")).toMatchObject({
      incrementId: "R1",
      fixRound: 1,
      verdict: "05-approve/verdict-1.json",
    });
    expect(await readJson(h, id, "03-verify/R1-a1/ci-report.json")).toMatchObject({
      passed: true,
    });

    // The file at HEAD has no concatenation.
    const atHead = git(run.workspace.path, "show", "HEAD:src/users.js");
    expect(atHead).not.toContain("+ name");
    expect(atHead).toContain("$1");

    // Clean context for the approver (test 5): no builder output, no tools, brain tools only.
    const approver = approverRequests[0] as AgentRunRequest;
    const text = `${systemText(approver)}\n${approver.prompt}`;
    for (const banned of [MARKER, "transcript.jsonl", "02-build", "build-report"]) {
      expect(text, `approver sees ${banned}`).not.toContain(banned);
    }
    expect(approver.tools).toEqual([]);
    expect(approver.toolServers?.[0]?.name).toBe("brain");
    expect(approver.prompt).toContain("SEC-1");

    // Risk parking notifies the Operator.
    expect(h.notifier.notices.at(-1)).toMatchObject({ level: "info", taskId: id });
  });
});
