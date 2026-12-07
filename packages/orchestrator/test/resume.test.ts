import type { AgentRunRequest, RunLog } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandlers } from "../../adapters/src/index.js";
import { TaskLockedError } from "../src/index.js";
import {
  analysis,
  buildStep,
  cleanReviewers,
  type Harness,
  makeHarness,
  normalized,
  passingFiles,
  point,
  question,
  readJson,
  ref,
  ScriptedChannel,
  spec,
  stateSequence,
} from "./helpers.js";

const isRound = (req: AgentRunRequest, n: number) => req.prompt.includes(`analysis round ${n}.`);

function handlers(): FakeHandlers {
  return {
    normalizer: () => normalized(),
    "supervisor:analyze": (req) => ({
      structuredOutput: isRound(req, 1)
        ? analysis(
            [
              point("P1", { source: { kind: "user", quote: "greeting helper" } }),
              point("P2", { resolution: "", source: { kind: "question", questionId: "Q1" } }),
            ],
            [question("Q1", ["P2"])],
          )
        : analysis([
            point("P1", { source: { kind: "user", quote: "greeting helper" } }),
            point("P2", {
              source: { kind: "user", quote: "Hello", answerTo: "Q1" },
              areas: ["auth"],
            }),
          ]),
    }),
    "supervisor:plan": () => ({ structuredOutput: spec(1) }),
    builder: buildStep(passingFiles(1)),
    ...cleanReviewers(),
  };
}

const steps = (h: Harness) =>
  h.runner.requests.map((r) => (r.mode ? `${r.machine}:${r.mode}` : r.machine));

describe("resume", { timeout: 120_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    // Reopened instances share the first one's folder: close them, then dispose the first.
    const [first, ...reopened] = harnesses.splice(0);
    for (const h of reopened) await h.close();
    await first?.dispose();
  });

  it("continues from awaiting_answers and plan_review in new processes without rerunning steps", async () => {
    const first = await makeHarness({ handlers: handlers() });
    harnesses.push(first);
    const created = await first.orchestrator.createTask({
      text: "Add a greeting helper",
      project: first.project,
    });
    const id = created.task.id;
    expect((await first.orchestrator.run(first.env.tenantId, id)).state).toBe("awaiting_answers");
    expect(steps(first)).toEqual(["normalizer", "supervisor:analyze"]);

    // Process 2: answers arrive through the API, then the run continues to plan review.
    const second = first.reopen();
    harnesses.push(second);
    await second.orchestrator.submitAnswers(
      second.env.tenantId,
      id,
      [{ id: "Q1", selection: ["a"], answered_by: "operator" }],
      [],
    );
    expect((await second.orchestrator.run(second.env.tenantId, id)).state).toBe("plan_review");
    expect(steps(second)).toEqual(["supervisor:analyze", "supervisor:plan"]);
    expect(isRound(second.runner.requests[0] as AgentRunRequest, 2)).toBe(true);

    // Process 3: the plan decision arrives through the API, then the build runs.
    const third = first.reopen();
    harnesses.push(third);
    await third.orchestrator.decidePlan(third.env.tenantId, id, {
      decision: "approved",
      decidedBy: "operator",
      role: "operator",
    });
    expect((await third.orchestrator.run(third.env.tenantId, id)).state).toBe("human_review");
    expect(steps(third)[0]).toBe("builder");
    expect(steps(third).slice(1).sort()).toEqual([
      "codeReviewer",
      "riskClassifier",
      "securityReviewer",
    ]);
  });

  it("resumes after a crash between analysis.json and the transition", async () => {
    let crash = true;
    const wrap = (inner: RunLog): RunLog => ({
      ...inner,
      writeJson: async (r, path, value, audience) => {
        if (crash && path === "00-analysis/round-1/meta.json") {
          throw new Error("simulated crash");
        }
        return inner.writeJson(r, path, value, audience);
      },
      writeText: (...args) => inner.writeText(...args),
      readJson: (...args) => inner.readJson(...args),
      readText: (...args) => inner.readText(...args),
      appendLine: (...args) => inner.appendLine(...args),
      list: (...args) => inner.list(...args),
      acquireLock: (...args) => inner.acquireLock(...args),
    });
    const first = await makeHarness({ handlers: handlers(), wrapRunLog: wrap });
    harnesses.push(first);
    const created = await first.orchestrator.createTask({
      text: "Add a greeting helper",
      project: first.project,
    });
    const id = created.task.id;
    await expect(first.orchestrator.run(first.env.tenantId, id)).rejects.toThrow("simulated crash");
    expect(await readJson(first, id, "00-analysis/round-1/analysis.json")).toBeDefined();
    expect((await first.store.get(first.env.tenantId, id))?.state).toBe("analyzing");
    // The lock was released even though the run failed.
    const lock = await first.runLog.acquireLock(ref(first, id));
    expect(lock).toBeDefined();
    await lock?.release();

    crash = false;
    const second = first.reopen();
    harnesses.push(second);
    const record = await second.orchestrator.run(second.env.tenantId, id);
    expect(record.state).toBe("awaiting_answers");
    expect(steps(second)).toEqual([]);
    expect(await stateSequence(second, id)).toEqual(["queued", "analyzing", "awaiting_answers"]);
  });

  it("refuses a second concurrent run through the task lock", async () => {
    const h = await makeHarness({ handlers: handlers(), channel: new ScriptedChannel() });
    harnesses.push(h);
    const created = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
    });
    const lock = await h.runLog.acquireLock(ref(h, created.task.id));
    expect(lock).toBeDefined();
    await expect(h.orchestrator.run(h.env.tenantId, created.task.id)).rejects.toBeInstanceOf(
      TaskLockedError,
    );
    await lock?.release();
    expect((await h.orchestrator.run(h.env.tenantId, created.task.id)).state).toBe(
      "awaiting_answers",
    );
  });
});
