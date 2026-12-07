import { existsSync, rmSync } from "node:fs";
import {
  type AgentRunRequest,
  RunStateSchema,
  TASK_STATES,
  type TaskState,
  WAITING_STATES,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandlers } from "../../adapters/src/index.js";
import { HANDLERS, isRunnable, RUNNABLE_STATES } from "../src/index.js";
import {
  analysis,
  buildStep,
  cleanReviewers,
  git,
  type Harness,
  makeHarness,
  normalized,
  passingFiles,
  point,
  question,
  readJson,
  ScriptedChannel,
  spec,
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
            point("P2", { source: { kind: "user", quote: "Hello", answerTo: "Q1" } }),
          ]),
    }),
    "supervisor:plan": () => ({ structuredOutput: spec(1) }),
    builder: buildStep(passingFiles(1)),
    ...cleanReviewers(),
  };
}

const answered = () =>
  new ScriptedChannel([
    {
      kind: "answered",
      answers: [{ id: "Q1", selection: ["a"], answered_by: "operator" }],
      unanswered: [],
    },
  ]);

const steps = (h: Harness) =>
  h.runner.requests.map((r) => (r.mode ? `${r.machine}:${r.mode}` : r.machine));

describe("RUNNABLE_STATES (R1)", () => {
  it("is the handler states minus the waiting states", () => {
    const handled = Object.keys(HANDLERS) as TaskState[];
    expect([...RUNNABLE_STATES].sort()).toEqual(
      handled.filter((s) => !WAITING_STATES.has(s)).sort(),
    );
    expect(RUNNABLE_STATES).toEqual(
      expect.arrayContaining(["queued", "analyzing", "building", "reviewing", "approving"]),
    );
  });

  it("puts every state with a handler in exactly one of the two sets", () => {
    for (const state of Object.keys(HANDLERS) as TaskState[]) {
      expect(isRunnable(state) !== WAITING_STATES.has(state), state).toBe(true);
    }
  });

  it("runs risk and automerge, waits at human_review, and never leases a terminal or waiting state (O1)", () => {
    expect(isRunnable("risk")).toBe(true);
    expect(isRunnable("automerge")).toBe(true);
    expect(RUNNABLE_STATES).toContain("risk");
    expect(RUNNABLE_STATES).toContain("automerge");
    expect(WAITING_STATES.has("human_review")).toBe(true);
    expect(isRunnable("human_review")).toBe(false);
    for (const state of TASK_STATES) {
      if (WAITING_STATES.has(state) || state === "done" || state === "cancelled") {
        expect(isRunnable(state), state).toBe(false);
      }
    }
  });
});

describe("drive with shouldContinue (R2) and workspace self-heal (W1)", {
  timeout: 120_000,
}, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    const [first, ...reopened] = harnesses.splice(0);
    for (const h of reopened) await h.close();
    await first?.dispose();
  });

  it("stops before the next handler and continues later from the same state", async () => {
    const h = await makeHarness({ handlers: handlers() });
    harnesses.push(h);
    const created = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
    });
    const id = created.task.id;
    const seen: TaskState[] = [];
    const stopped = await h.orchestrator.run(h.env.tenantId, id, {
      shouldContinue: (record) => {
        seen.push(record.state);
        return record.state !== "analyzing";
      },
    });
    expect(stopped.state).toBe("analyzing");
    expect(seen).toEqual(["queued", "analyzing"]);
    expect(steps(h)).toEqual(["normalizer"]);
    // An async predicate works the same; a plain run continues from analyzing.
    expect(
      (await h.orchestrator.run(h.env.tenantId, id, { shouldContinue: async () => true })).state,
    ).toBe("awaiting_answers");
    expect(steps(h)).toEqual(["normalizer", "supervisor:analyze"]);
  });

  it("the waiting-only predicate handles the answers and returns at analyzing", async () => {
    const first = await makeHarness({ handlers: handlers() });
    harnesses.push(first);
    const created = await first.orchestrator.createTask({
      text: "Add a greeting helper",
      project: first.project,
    });
    const id = created.task.id;
    expect((await first.orchestrator.run(first.env.tenantId, id)).state).toBe("awaiting_answers");

    const second = first.reopen({ channel: answered() });
    harnesses.push(second);
    const waitsOnly = { shouldContinue: (r: { state: TaskState }) => WAITING_STATES.has(r.state) };
    const record = await second.orchestrator.run(second.env.tenantId, id, waitsOnly);
    expect(record.state).toBe("analyzing");
    expect(steps(second)).toEqual([]);
    expect(second.channel.questionnaires).toHaveLength(1);
    // A runnable state with the same predicate does nothing.
    expect((await second.orchestrator.run(second.env.tenantId, id, waitsOnly)).state).toBe(
      "analyzing",
    );
    expect((await second.orchestrator.run(second.env.tenantId, id)).state).toBe("human_review");
    expect(steps(second).slice(0, 3)).toEqual(["supervisor:analyze", "supervisor:plan", "builder"]);
  });

  it("recreates a deleted worktree from the task branch and rewrites run.json (W1)", async () => {
    const first = await makeHarness({ handlers: handlers() });
    harnesses.push(first);
    const created = await first.orchestrator.createTask({
      text: "Add a greeting helper",
      project: first.project,
    });
    const id = created.task.id;
    expect((await first.orchestrator.run(first.env.tenantId, id)).state).toBe("awaiting_answers");
    const before = RunStateSchema.parse(await readJson(first, id, "run.json")).workspace;
    expect(before).toBeDefined();
    const path = before?.path as string;
    expect(existsSync(path)).toBe(true);
    rmSync(path, { recursive: true, force: true });
    expect(existsSync(path)).toBe(false);

    const second = first.reopen({ channel: answered() });
    harnesses.push(second);
    expect((await second.orchestrator.run(second.env.tenantId, id)).state).toBe("human_review");
    const after = RunStateSchema.parse(await readJson(second, id, "run.json")).workspace;
    expect(after).toEqual(before);
    expect(existsSync(path)).toBe(true);
    expect(git(path, "rev-parse", "--abbrev-ref", "HEAD")).toBe(before?.branch);
    expect(git(first.repo, "worktree", "list", "--porcelain")).toContain(before?.branch as string);
  });
});
