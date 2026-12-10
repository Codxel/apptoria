import {
  type PreviewConfig,
  RiskGateCheckSchema,
  RunStateSchema,
  type SupervisorPlanOutput,
  type TaskRecord,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler, FakeHandlers } from "../../adapters/src/index.js";
import {
  autoMergeConfig,
  buildStep,
  COPY_CHANGE_FILES,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  ref,
  simpleHandlers,
  spec,
} from "./helpers.js";

/** Milestone 6 WP7: feedback on previews (tests O7 to O10). */

const PER_MILESTONE: PreviewConfig = { mode: "per_milestone" };
const COMMENT = "Orders need a delivery date";

type Holder = { h?: Harness };

/** A builder that records feedback on a preview while it builds, then builds as usual. */
function builderWithFeedback(holder: Holder, previewId: string, n: number): FakeHandler {
  return async (req, callIndex) => {
    const h = holder.h as Harness;
    const result = await h.orchestrator.addPreviewFeedback(h.env.tenantId, req.taskId, {
      previewId,
      text: COMMENT,
      by: "operator",
    });
    expect(result).toMatchObject({ status: "recorded", ref: `${previewId}/F1` });
    return buildStep(passingFiles(n))(req, callIndex);
  };
}

function handlers(input: {
  plans: SupervisorPlanOutput[];
  builders: FakeHandler[];
  extra?: FakeHandlers;
}): FakeHandlers {
  return {
    ...simpleHandlers(input.builders),
    "supervisor:plan": (_req, callIndex) => ({
      structuredOutput: input.plans[Math.min(callIndex, input.plans.length - 1)],
    }),
    ...input.extra,
  };
}

const builders = (holder: Holder, count: number, feedbackAt = 2, previewId = "P1") =>
  Array.from({ length: count }, (_, i) =>
    i + 1 === feedbackAt
      ? builderWithFeedback(holder, previewId, i + 1)
      : buildStep(passingFiles(i + 1)),
  );

const run = (h: Harness, id: string, until?: (r: TaskRecord) => boolean | Promise<boolean>) =>
  h.orchestrator.run(
    h.env.tenantId,
    id,
    until ? { shouldContinue: async (r) => !(await until(r)) } : {},
  );

async function transitions(h: Harness, id: string): Promise<string[]> {
  return (await h.store.events(h.env.tenantId, id)).map((e) => `${e.from ?? ""}->${e.to}`);
}

async function runState(h: Harness, id: string) {
  return RunStateSchema.parse(await readJson(h, id, "run.json"));
}

const requestsOf = (h: Harness, machine: string, mode?: string) =>
  h.runner.requests.filter((r) => r.machine === machine && (mode === undefined || r.mode === mode));

async function verified(h: Harness, id: string): Promise<string[]> {
  return (await h.runLog.list(ref(h, id), "03-verify/"))
    .filter((p) => p.endsWith("/ci-report.json"))
    .map((p) => p.split("/")[1] as string)
    .sort();
}

describe("feedback on previews (milestone 6 WP7)", { timeout: 300_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });
  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }

  it("O7: feedback with increments left goes to the analysis, the plan keeps the built increments, and the build goes on", async () => {
    const holder: Holder = {};
    const h = await harness({
      handlers: handlers({ plans: [spec(3)], builders: builders(holder, 3) }),
    });
    holder.h = h;
    const { task } = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
      previews: PER_MILESTONE,
    });
    expect((await run(h, task.id)).state).toBe("human_review");

    const moves = await transitions(h, task.id);
    expect(moves).toContain("previewing->analyzing");
    expect(moves.filter((m) => m === "plan_ready->building")).toHaveLength(2);
    expect(moves).not.toContain("plan_ready->plan_review");
    const note = (await h.store.events(h.env.tenantId, task.id)).find(
      (e) => e.to === "analyzing" && e.from === "previewing",
    )?.note;
    expect(note).toBe("Feedback P1/F1 on a preview: keep refining");

    const state = await runState(h, task.id);
    expect(state.consumedFeedback).toEqual(["P1/F1"]);
    expect(state.feedbackResume).toBeUndefined();
    expect(state.planVersion).toBe(2);
    const input = (await readJson(h, task.id, "00-analysis/round-2/input.json")) as {
      pendingFeedback?: string;
    };
    expect(input.pendingFeedback).toContain(`"${COMMENT}"`);
    expect(input.pendingFeedback).toContain('On preview P1 (increment I1 "Increment 1"');
    expect(input.pendingFeedback).toContain("Increments I1 to I2 are built and verified.");
    expect(await readJson(h, task.id, "01-spec/spec.v1.json")).toMatchObject({
      increments: spec(3).increments,
    });

    const analyses = requestsOf(h, "supervisor", "analyze");
    expect(analyses).toHaveLength(2);
    expect(analyses[1]?.prompt).toContain(COMMENT);
    const plans = requestsOf(h, "supervisor", "plan");
    expect(plans).toHaveLength(2);
    expect(plans[0]?.prompt).not.toContain("built_increments");
    expect(plans[1]?.prompt).toContain("built_increments");
    expect(plans[1]?.prompt).toContain("Increment 2");

    // I1 and I2 are not built again: three builder calls, one verification each.
    expect(requestsOf(h, "builder")).toHaveLength(3);
    expect(await verified(h, task.id)).toEqual(["I1-a1", "I2-a1", "I3-a1"]);
    const approvals = (
      (await h.runLog.readText(ref(h, task.id), "00-analysis/approvals.jsonl")) ?? ""
    )
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as { planVersion: number; decision: string });
    expect(approvals.map((a) => [a.planVersion, a.decision])).toEqual([
      [1, "auto"],
      [2, "auto"],
    ]);
    expect(h.notifier.notices.map((n) => n.message)).toContain(
      `Feedback P1/F1 goes into the analysis (round 2). The plan is updated; you are asked only if the scope changes.`,
    );
    // The entry is taken exactly once: the last increment's preview did not send it again.
    expect(moves.filter((m) => m.endsWith("->analyzing"))).toHaveLength(2);
  });

  it("O8: feedback that changes the scope waits at plan_review; refine keeps the cursor; approval builds the rest", async () => {
    const holder: Holder = {};
    const h = await harness({
      handlers: handlers({ plans: [spec(3), spec(4)], builders: builders(holder, 4) }),
    });
    holder.h = h;
    const { task } = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
      previews: PER_MILESTONE,
    });
    expect((await run(h, task.id)).state).toBe("plan_review");
    expect(h.channel.plans.at(-1)?.reasons).toEqual(["feedback_changes_scope"]);
    expect((await runState(h, task.id)).feedbackResume).toEqual({ builtCount: 2 });

    await h.orchestrator.decidePlan(h.env.tenantId, task.id, {
      decision: "refine",
      comments: "Keep the delivery date optional",
      decidedBy: "operator",
      role: "operator",
    });
    expect((await run(h, task.id)).state).toBe("plan_review");
    expect((await runState(h, task.id)).feedbackResume).toEqual({ builtCount: 2 });
    expect(requestsOf(h, "supervisor", "plan").at(-1)?.prompt).toContain("built_increments");

    await h.orchestrator.decidePlan(h.env.tenantId, task.id, {
      decision: "approved",
      decidedBy: "operator",
      role: "operator",
    });
    expect((await run(h, task.id)).state).toBe("human_review");
    expect(requestsOf(h, "builder")).toHaveLength(4);
    expect(await verified(h, task.id)).toEqual(["I1-a1", "I2-a1", "I3-a1", "I4-a1"]);
    const state = await runState(h, task.id);
    expect(state.feedbackResume).toBeUndefined();
    expect(state.incrementIndex).toBe(3);
  });

  it("O8: a new_project task approved before does not wait again for an unchanged scope", async () => {
    const holder: Holder = {};
    const h = await harness({
      handlers: handlers({ plans: [spec(3), spec(3)], builders: builders(holder, 3) }),
    });
    holder.h = h;
    const { task } = await h.orchestrator.createTask({
      text: "A new app",
      project: h.project,
      kind: "new_project",
      // Milestone 8 item 35: the default is auto now; this scenario is the per_milestone one.
      previews: { mode: "per_milestone" },
    });
    expect(task.previews).toEqual({ mode: "per_milestone" });
    expect((await run(h, task.id)).state).toBe("plan_review");
    await h.orchestrator.decidePlan(h.env.tenantId, task.id, {
      decision: "approved",
      decidedBy: "operator",
      role: "operator",
    });
    expect((await run(h, task.id)).state).toBe("human_review");
    const moves = await transitions(h, task.id);
    expect(moves.filter((m) => m === "plan_ready->plan_review")).toHaveLength(1);
    expect(moves).toContain("previewing->analyzing");
    expect(requestsOf(h, "builder")).toHaveLength(3);
  });

  it("O9: a plan that changes a built increment is rejected, retried once, blocks, and unblock plans again", async () => {
    const holder: Holder = {};
    const renamed = spec(3);
    renamed.increments = renamed.increments.map((i, n) =>
      n === 0 ? { ...i, title: "Something else" } : i,
    );
    const h = await harness({
      handlers: handlers({
        plans: [spec(3), renamed, renamed, spec(3)],
        builders: builders(holder, 3),
      }),
    });
    holder.h = h;
    const { task } = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
      previews: PER_MILESTONE,
    });
    expect((await run(h, task.id)).state).toBe("blocked");
    const blocked = await runState(h, task.id);
    expect(blocked.blockedFrom).toBe("analyzing");
    expect(blocked.feedbackResume).toEqual({ builtCount: 2 });
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(3);

    await h.orchestrator.unblock(h.env.tenantId, task.id);
    expect((await run(h, task.id)).state).toBe("human_review");
    const plans = requestsOf(h, "supervisor", "plan");
    expect(plans).toHaveLength(4);
    expect(plans[3]?.prompt).toContain("built_increments");
    const input = (await readJson(h, task.id, "00-analysis/round-2/input.json")) as {
      pendingFeedback?: string;
    };
    expect(input.pendingFeedback).toContain(COMMENT);
    expect(await verified(h, task.id)).toEqual(["I1-a1", "I2-a1", "I3-a1"]);
  });

  it("O10: late feedback stops an automatic merge with feedback_pending", async () => {
    const plain = await harness({
      handlers: handlers({ plans: [spec(1)], builders: [buildStep(COPY_CHANGE_FILES)] }),
      config: autoMergeConfig(),
    });
    const control = await plain.orchestrator.createTask({
      text: "Add a greeting helper",
      project: plain.project,
      previews: PER_MILESTONE,
    });
    expect((await run(plain, control.task.id)).state).toBe("done");

    const h = await harness({
      handlers: handlers({ plans: [spec(1)], builders: [buildStep(COPY_CHANGE_FILES)] }),
      config: autoMergeConfig(),
    });
    const { task } = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
      previews: PER_MILESTONE,
    });
    expect((await run(h, task.id, (r) => r.state === "reviewing")).state).toBe("reviewing");
    const added = await h.orchestrator.addPreviewFeedback(h.env.tenantId, task.id, {
      text: COMMENT,
      by: "operator",
    });
    expect(added).toMatchObject({ status: "recorded", ref: "P1/F1", when: "past_last" });
    expect((await run(h, task.id)).state).toBe("human_review");
    const check = RiskGateCheckSchema.parse(await readJson(h, task.id, "06-risk/risk-gate.json"));
    expect(check.conclusion).toBe("action_required");
    expect(check.blockers).toEqual(["feedback_pending"]);
    expect((await runState(h, task.id)).consumedFeedback).toBeUndefined();
  });

  it("refuses feedback on a finished task and on a task with no preview", async () => {
    const h = await harness({
      handlers: handlers({ plans: [spec(1)], builders: [buildStep(passingFiles(1))] }),
    });
    const off = await h.orchestrator.createTask({ text: "Add a helper", project: h.project });
    expect(
      await h.orchestrator.addPreviewFeedback(h.env.tenantId, off.task.id, {
        text: COMMENT,
        by: "operator",
      }),
    ).toMatchObject({ status: "refused", reason: "no_preview" });
    await expect(
      h.orchestrator.addPreviewFeedback(h.env.tenantId, off.task.id, { text: " ", by: "operator" }),
    ).rejects.toThrow(/empty/);
    await expect(
      h.orchestrator.addPreviewFeedback(h.env.tenantId, off.task.id, {
        text: "x".repeat(4001),
        by: "operator",
      }),
    ).rejects.toThrow(/4,000/);
    await h.orchestrator.cancel(h.env.tenantId, off.task.id, "operator");
    expect(
      await h.orchestrator.addPreviewFeedback(h.env.tenantId, off.task.id, {
        text: COMMENT,
        by: "operator",
      }),
    ).toMatchObject({ status: "refused", reason: "finished" });
  });
});
