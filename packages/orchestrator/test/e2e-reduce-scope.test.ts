import {
  type FactoryConfig,
  PlanApprovalSchema,
  PlanReduceRecordSchema,
  SpecSchema,
  type SupervisorReduceOutput,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler } from "../../adapters/src/index.js";
import { ReduceScopeRefusedError } from "../src/index.js";
import {
  buildStep,
  type Harness,
  LEGACY_RESERVES,
  makeHarness,
  passingFiles,
  readJson,
  simpleHandlers,
  spec,
  startTask,
  testConfig,
} from "./helpers.js";

/**
 * `apptoria resume T-NNNN --reduce-scope "<text>"` (decision 0030) through the orchestrator with
 * the fake engine: the approved plan of a stopped task gets smaller, built parts stay, and the
 * task resumes as a normal resume does.
 */

const TEXT = "Leave the third part out";

/** Build reserve 0.50: a task of $1 stops before part 2 once part 1 cost $0.60. */
function reserveConfig(): FactoryConfig {
  return { ...testConfig(), budget: { stepReserveUsd: { ...LEGACY_RESERVES, build: 0.5 } } };
}

const requestsOf = (h: Harness, machine: string, mode?: string) =>
  h.runner.requests.filter((r) => r.machine === machine && (mode === undefined || r.mode === mode));

/** The plan of three parts as the supervisor would return it, minus `drop`. */
function reduced(drop: string[] = ["I3"]): SupervisorReduceOutput {
  const plan = spec(3);
  const kept = plan.increments.filter((i) => !drop.includes(i.id));
  const criteria = new Set(kept.flatMap((i) => i.criteria));
  return {
    reason: "The Operator leaves part 3 out.",
    increments: kept.map((i) => ({
      id: i.id,
      title: i.title,
      description: i.description ?? "",
      criteria: [...i.criteria],
    })),
    acceptanceCriteria: plan.acceptanceCriteria
      .filter((c) => criteria.has(c.id))
      .map((c) => ({ id: c.id, text: c.text })),
    scope: [...plan.scope],
    outOfScope: [...plan.outOfScope, "Part 3"],
    affectedFiles: [...plan.affectedFiles],
    captures: [],
  };
}

describe("resume --reduce-scope (decision 0030)", { timeout: 300_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });

  async function stoppedTask(reduce: FakeHandler | FakeHandler[]) {
    const h = await makeHarness({
      config: reserveConfig(),
      handlers: {
        ...simpleHandlers([
          buildStep(passingFiles(1), { costUsd: 0.6 }),
          buildStep(passingFiles(2)),
          buildStep(passingFiles(3)),
        ]),
        "supervisor:plan": () => ({ structuredOutput: spec(3) }),
        "supervisor:reduce": reduce,
      },
    });
    harnesses.push(h);
    const { id, record } = await startTask(h, "Add a greeting helper", { budgetUsd: 1 });
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("Budget reserve: the next step (build)");
    expect(requestsOf(h, "builder")).toHaveLength(1);
    return { h, id };
  }

  it("drops a part not built, keeps the built one, needs no new plan approval, and resumes", async () => {
    const { h, id } = await stoppedTask(() => ({ structuredOutput: reduced() }));
    await h.orchestrator.addBudget(h.env.tenantId, id, 2, "operator");
    const result = await h.orchestrator.reduceScope(h.env.tenantId, id, {
      text: TEXT,
      by: "operator",
    });
    expect(result).toEqual({
      fromVersion: 1,
      planVersion: 2,
      built: [{ id: "I1", title: "Increment 1" }],
      dropped: [{ id: "I3", title: "Increment 3" }],
      shrunk: [],
      droppedCriteria: ["AC3"],
      toReview: false,
    });
    // The new plan version, its approval by the same request, and the record.
    const next = SpecSchema.parse(await readJson(h, id, "01-spec/spec.json"));
    expect(next.increments.map((i) => i.id)).toEqual(["I1", "I2"]);
    expect(next.outOfScope).toContain("Part 3");
    expect(SpecSchema.parse(await readJson(h, id, "01-spec/spec.v1.json")).increments).toHaveLength(
      3,
    );
    const approval = PlanApprovalSchema.parse(await readJson(h, id, "00-analysis/approval.json"));
    expect(approval).toMatchObject({ planVersion: 2, decision: "approved", decidedBy: "operator" });
    expect(approval.comments).toContain(TEXT);
    const reduceRecord = PlanReduceRecordSchema.parse(
      await readJson(h, id, "01-spec/reduce/v1/reduce.json"),
    );
    expect(reduceRecord).toMatchObject({ status: "applied", text: TEXT, newPlanVersion: 2 });
    const events = (
      (await h.runLog.readText({ tenantId: h.env.tenantId, taskId: id }, "events.jsonl")) ?? ""
    )
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { note?: string; data?: Record<string, unknown> });
    const notice = events.find((e) => e.data?.reduceScope === "applied");
    expect(notice?.data).toMatchObject({ text: TEXT, dropped: ["I3"], planVersion: 2 });
    // The reviewers and the approver will see it as an Operator decision.
    const decisions = (await h.runLog.readText(
      { tenantId: h.env.tenantId, taskId: id },
      "operator-instructions.jsonl",
    )) as string;
    expect(decisions).toContain(TEXT);
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("blocked");

    // A normal resume: part 2 is built, part 3 never is, and no plan review is asked.
    await h.orchestrator.unblock(h.env.tenantId, id);
    const done = await h.orchestrator.run(h.env.tenantId, id);
    expect(done.state).toBe("human_review");
    expect(requestsOf(h, "builder")).toHaveLength(2);
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(1);
    expect(h.channel.plans).toHaveLength(0);
  });

  it("sends the task to review when every part left is built", async () => {
    const { h, id } = await stoppedTask(() => ({ structuredOutput: reduced(["I2", "I3"]) }));
    await h.orchestrator.addBudget(h.env.tenantId, id, 2, "operator");
    const result = await h.orchestrator.reduceScope(h.env.tenantId, id, {
      text: "Only the first part",
      by: "operator",
    });
    expect(result.toReview).toBe(true);
    await h.orchestrator.unblock(h.env.tenantId, id);
    const done = await h.orchestrator.run(h.env.tenantId, id);
    expect(done.state).toBe("human_review");
    expect(requestsOf(h, "builder")).toHaveLength(1);
  });

  it("refuses an answer that changes a built part, after one retry, and leaves the task as it was", async () => {
    const touched = (): { structuredOutput: SupervisorReduceOutput } => {
      const out = reduced();
      out.increments[0] = {
        ...(out.increments[0] as SupervisorReduceOutput["increments"][number]),
        title: "A new first part",
      };
      return { structuredOutput: out };
    };
    const { h, id } = await stoppedTask([touched, touched]);
    const before = await readJson(h, id, "01-spec/spec.json");
    await expect(
      h.orchestrator.reduceScope(h.env.tenantId, id, { text: TEXT, by: "operator" }),
    ).rejects.toThrow(ReduceScopeRefusedError);
    // One retry, with the violation explained.
    const calls = requestsOf(h, "supervisor", "reduce");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.prompt).toContain('built increment I1 has another title; keep "Increment 1"');
    expect(await readJson(h, id, "01-spec/spec.json")).toEqual(before);
    const approval = PlanApprovalSchema.parse(await readJson(h, id, "00-analysis/approval.json"));
    expect(approval.planVersion).toBe(1);
    const record = await h.store.get(h.env.tenantId, id);
    expect(record?.state).toBe("blocked");
    expect(
      PlanReduceRecordSchema.parse(await readJson(h, id, "01-spec/reduce/v1/reduce.json")).status,
    ).toBe("refused");
  });

  it("refuses a task that is not blocked or has no approved plan", async () => {
    const h = await makeHarness({ handlers: simpleHandlers(buildStep(passingFiles(1))) });
    harnesses.push(h);
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    await expect(
      h.orchestrator.reduceScope(h.env.tenantId, id, { text: TEXT, by: "operator" }),
    ).rejects.toThrow("works on a stopped (blocked) task with an approved plan");
  });
});
