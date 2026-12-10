import { PlanRefreshRecordSchema, SpecSchema, TurnStartSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler } from "../../adapters/src/index.js";
import { type Harness, makeHarness, readJson } from "./helpers.js";
import {
  appendLine,
  create,
  drive,
  refreshPlanOf,
  runEvents,
  type TaskScript,
  TURN_REPO_FILES,
  turnHandlers,
} from "./turn-helpers.js";

/** Milestone 8 item 12: the plan is refreshed when the default branch moved under it. */

const OPERATOR = "operator";
const RECORD = "01-spec/refresh/v1/refresh.json";

describe("plan refresh at build start (milestone 8 item 12)", { timeout: 300_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });
  async function harness(scripts: Record<string, TaskScript>): Promise<Harness> {
    const h = await makeHarness({
      handlers: turnHandlers(scripts),
      repoFiles: TURN_REPO_FILES,
      claims: true,
    });
    harnesses.push(h);
    return h;
  }

  /** T1 merges a change to the shared plan file while T2 waits for its turn, then T2 builds. */
  async function runPair(h: Harness): Promise<{ t1: string; t2: string }> {
    const [t1, t2] = [await create(h), await create(h)];
    expect((await drive(h, t1)).state).toBe("human_review");
    expect((await drive(h, t2)).state).toBe("awaiting_turn");
    await h.orchestrator.approveChange(h.env.tenantId, t1, { decidedBy: OPERATOR });
    expect((await drive(h, t1)).state).toBe("done");
    expect((await drive(h, t2)).state).toBe("human_review");
    return { t1, t2 };
  }

  const refreshCalls = (h: Harness, taskId: string) =>
    h.runner.requests.filter(
      (r) => r.machine === "supervisor" && r.mode === "refresh" && r.taskId === taskId,
    );

  it("applies a bounded refresh before the build, with no Operator approval", async () => {
    const refresh: FakeHandler = (req) => {
      const plan = refreshPlanOf(req);
      return {
        structuredOutput: {
          affectedFiles: [...plan.affectedFiles, "docs/usage.md"],
          captures: plan.captures,
          increments: [{ id: "I1", description: "Extend the guide that the other task started." }],
          criterionRoutes: [],
          reason: "The guide now has a section this task builds on.",
        },
      };
    };
    const h = await harness({
      "T-0001": { files: ["docs/guide.md"], builder: appendLine("docs/guide.md", "one") },
      "T-0002": {
        files: ["docs/guide.md"],
        builder: appendLine("docs/guide.md", "two"),
        refresh,
      },
    });
    const { t1, t2 } = await runPair(h);
    // Only the task whose plan files changed under it refreshed.
    expect(refreshCalls(h, t1)).toHaveLength(0);
    const calls = refreshCalls(h, t2);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.prompt).toContain('"path": "docs/guide.md"');
    expect(calls[0]?.prompt).toContain('"in_plan": true');
    const turn = TurnStartSchema.parse(await readJson(h, t2, "01-spec/turn.json"));
    expect(PlanRefreshRecordSchema.parse(await readJson(h, t2, RECORD))).toMatchObject({
      status: "applied",
      planVersion: 1,
      planBaseSha: turn.planBaseSha,
      startBaseSha: turn.startBaseSha,
      changedInPlan: ["docs/guide.md"],
      edits: { affectedFiles: true, captures: false, increments: ["I1"], routes: [] },
      // Milestone 8 item 19: the project map is part of the input.
      projectMap: true,
    });
    expect(calls[0]?.prompt).toContain("<project_map>");
    const spec = SpecSchema.parse(await readJson(h, t2, "01-spec/spec.json"));
    expect(spec.affectedFiles).toEqual(["docs/guide.md", "docs/usage.md"]);
    expect(spec.increments[0]?.description).toBe("Extend the guide that the other task started.");
    // The old plan is kept beside it; scope, criteria, and increments did not change.
    const before = SpecSchema.parse(await readJson(h, t2, "01-spec/refresh/v1/spec-before.json"));
    expect(spec.scope).toEqual(before.scope);
    expect(spec.acceptanceCriteria).toEqual(before.acceptanceCriteria);
    expect(spec.increments.map((i) => i.id)).toEqual(before.increments.map((i) => i.id));
    // The builder worked from the refreshed plan, with the note on what changed.
    const build = h.runner.requests.find((r) => r.machine === "builder" && r.taskId === t2);
    expect(build?.prompt).toContain("Extend the guide that the other task started.");
    expect(build?.prompt).toContain("<changed_since_plan>");
    const notes = (await runEvents(h, t2)).map((e) => e.note ?? "");
    expect(notes.some((n) => n.startsWith("Plan refreshed against the default branch"))).toBe(true);
    // No plan approval was asked for.
    expect(await readJson(h, t2, "00-analysis/approval.json")).toMatchObject({
      decision: "auto",
    });
  });

  it("keeps the old plan with a warning when the refresh cannot be used", async () => {
    const bad: FakeHandler = (req) => ({
      structuredOutput: {
        affectedFiles: refreshPlanOf(req).affectedFiles,
        captures: [],
        increments: [{ id: "I7", description: "A new increment." }],
        criterionRoutes: [],
        reason: "Adds an increment.",
      },
    });
    const h = await harness({
      "T-0001": { files: ["docs/guide.md"], builder: appendLine("docs/guide.md", "one") },
      "T-0002": {
        files: ["docs/guide.md"],
        builder: appendLine("docs/guide.md", "two"),
        refresh: bad,
      },
    });
    const { t2 } = await runPair(h);
    const record = PlanRefreshRecordSchema.parse(await readJson(h, t2, RECORD));
    expect(record.status).toBe("failed");
    expect(record.reason).toContain("increment I7 is not in the plan");
    const spec = SpecSchema.parse(await readJson(h, t2, "01-spec/spec.json"));
    expect(spec.affectedFiles).toEqual(["docs/guide.md"]);
    expect(await readJson(h, t2, "01-spec/refresh/v1/spec-before.json")).toBeUndefined();
    const warnings = (await runEvents(h, t2))
      .map((e) => e.note ?? "")
      .filter((n) => n.startsWith("Warning: plan refresh failed"));
    expect(warnings).toHaveLength(1);
  });

  it("does not refresh when no changed file of the default branch is under a plan path", async () => {
    const h = await harness({
      // T1's plan names the guide, so T2 waits, but T1 only changes another file.
      "T-0001": { files: ["docs/guide.md"], builder: appendLine("src/b.txt", "one") },
      "T-0002": { files: ["docs/guide.md"], builder: appendLine("docs/guide.md", "two") },
    });
    const { t2 } = await runPair(h);
    const turn = TurnStartSchema.parse(await readJson(h, t2, "01-spec/turn.json"));
    expect(turn.refreshed).toBe(true);
    expect(turn.changed).toEqual([]);
    expect(refreshCalls(h, t2)).toHaveLength(0);
    expect(await readJson(h, t2, RECORD)).toBeUndefined();
  });
});
