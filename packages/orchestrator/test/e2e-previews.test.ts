import {
  assertClientSafe,
  CiReportSchema,
  FailureRecordSchema,
  type PreviewConfig,
  PreviewSchema,
  type RunLog,
  RunStateSchema,
  type TaskRecord,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler, FakeHandlers } from "../../adapters/src/index.js";
import {
  autoMergeConfig,
  buildStep,
  type Harness,
  makeHarness,
  noteReply,
  passingFiles,
  readJson,
  ref,
  simpleHandlers,
  spec,
  stateSequence,
  testConfig,
} from "./helpers.js";

/** Milestone 6 WP5: recording previews in the task flow (tests O2 to O6, O11, O12). */

const OPERATOR = "operator";
const PER_MILESTONE: PreviewConfig = { mode: "per_milestone" };

function handlers(
  increments: number,
  extra: FakeHandlers = {},
  builders?: FakeHandler[],
): FakeHandlers {
  return {
    ...simpleHandlers(
      builders ?? Array.from({ length: increments + 2 }, (_, i) => buildStep(passingFiles(i + 1))),
    ),
    "supervisor:plan": () => ({ structuredOutput: spec(increments) }),
    ...extra,
  };
}

async function create(
  h: Harness,
  previews?: PreviewConfig,
  extra: { budgetUsd?: number } = {},
): Promise<string> {
  const created = await h.orchestrator.createTask({
    text: "Add a greeting helper",
    project: h.project,
    ...(previews ? { previews } : {}),
    ...extra,
  });
  return created.task.id;
}

const run = (h: Harness, id: string, until?: (r: TaskRecord) => boolean) =>
  h.orchestrator.run(h.env.tenantId, id, until ? { shouldContinue: (r) => !until(r) } : {});

const rowsOf = async (h: Harness, id: string) =>
  (await h.previews?.list(h.env.tenantId, { taskId: id })) ?? [];

const noteCalls = (h: Harness) =>
  h.runner.requests.filter((r) => r.machine === "previewNote").length;

async function previewOf(h: Harness, id: string, previewId: string) {
  return PreviewSchema.parse(await readJson(h, id, `previews/${previewId}/preview.json`));
}

async function reportOf(h: Harness, id: string, unitId: string, attempt = 1) {
  return CiReportSchema.parse(
    await readJson(h, id, `03-verify/${unitId}-a${attempt}/ci-report.json`),
  );
}

async function transitions(h: Harness, id: string): Promise<string[]> {
  return (await h.store.events(h.env.tenantId, id)).map((e) => `${e.from ?? ""}->${e.to}`);
}

async function runState(h: Harness, id: string) {
  return RunStateSchema.parse(await readJson(h, id, "run.json"));
}

async function stateOf(h: Harness, id: string) {
  return (await h.store.get(h.env.tenantId, id))?.state;
}

/**
 * A run log that dies at a point: the matching write throws, and every later call throws too,
 * as if the process had been killed there. `after` performs the write first.
 */
function dyingRunLog(
  when: (path: string, value: unknown) => boolean | Promise<boolean>,
  options: { after?: boolean } = {},
) {
  const control = { armed: true, dead: false };
  const check = () => {
    if (control.dead) throw new Error("simulated crash");
  };
  const wrap = (inner: RunLog): RunLog => ({
    writeJson: async (r, path, value, audience) => {
      check();
      const hit = control.armed && (await when(path, value));
      if (hit && !options.after) {
        control.dead = true;
        throw new Error("simulated crash");
      }
      await inner.writeJson(r, path, value, audience);
      if (hit) {
        control.dead = true;
        throw new Error("simulated crash");
      }
    },
    writeText: async (...args) => {
      check();
      return inner.writeText(...args);
    },
    writeBytes: async (...args) => {
      check();
      return inner.writeBytes(...args);
    },
    readJson: async (...args) => {
      check();
      return inner.readJson(...args);
    },
    readText: async (...args) => {
      check();
      return inner.readText(...args);
    },
    appendLine: async (...args) => {
      check();
      return inner.appendLine(...args);
    },
    list: async (...args) => {
      check();
      return inner.list(...args);
    },
    localDir: (...args) => inner.localDir(...args),
    acquireLock: (...args) => inner.acquireLock(...args),
  });
  return { control, wrap };
}

describe("recording previews (milestone 6 WP5)", { timeout: 240_000 }, () => {
  const harnesses: Harness[] = [];
  const reopened: Harness[] = [];
  afterEach(async () => {
    for (const h of reopened.splice(0)) await h.close();
    for (const h of harnesses.splice(0)) await h.dispose();
  });
  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }
  function reopen(h: Harness): Harness {
    const next = h.reopen();
    reopened.push(next);
    return next;
  }

  it("per_milestone records a preview and a note for each verified increment and goes on at once", async () => {
    const h = await harness({ handlers: handlers(2) });
    const id = await create(h, PER_MILESTONE);
    expect((await run(h, id)).state).toBe("human_review");
    const moves = await transitions(h, id);
    expect(moves).toEqual(
      expect.arrayContaining([
        "verifying->previewing",
        "previewing->building",
        "previewing->reviewing",
      ]),
    );
    expect(moves.filter((m) => m === "verifying->previewing")).toHaveLength(2);
    const rows = await rowsOf(h, id);
    expect(rows.map((r) => [r.previewId, r.unitId, r.status, r.desired, r.trigger])).toEqual([
      ["P1", "I1", "requested", "running", "per_milestone"],
      ["P2", "I2", "requested", "running", "per_milestone"],
    ]);
    expect(rows[0]?.commitSha).toBe((await reportOf(h, id, "I1")).headSha);
    expect(rows[1]?.commitSha).toBe((await reportOf(h, id, "I2")).headSha);
    expect(noteCalls(h)).toBe(2);
    const p1 = await previewOf(h, id, "P1");
    expect(p1).toMatchObject({
      id: "P1",
      incrementId: "I1",
      incrementTitle: "Increment 1",
      host: "local",
      note: { source: "model" },
      requestedBy: "factory",
      sampleData: "none",
    });
    expect(p1.label).toMatch(/^Preview, not the final version - T-0001 P1 - \d{4}-\d{2}-\d{2}$/);
    const note = (await h.runLog.readText(ref(h, id), "previews/P1/what-to-test.md")) ?? "";
    expect(note).toContain("# What to test: Increment 1");
    expect(note).toContain("Try the new part");
    expect(() =>
      assertClientSafe(note, { extraTerms: ["claude-sonnet-5-5", "anthropic"] }),
    ).not.toThrow();
    const events = (await h.store.events(h.env.tenantId, id)).length;
    expect(events).toBeGreaterThan(0);
    const log = (await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "";
    expect(log).toContain(`Preview P1 recorded for I1 at ${rows[0]?.commitSha.slice(0, 7)}`);
    expect(await readJson(h, id, "previews/P1/note/meta.json")).toMatchObject({
      machine: "previewNote",
      step: "preview_note",
    });
  });

  it("sends one notice when no runner is live to serve the preview", async () => {
    const h = await harness({ handlers: handlers(1), runnerLive: async () => false });
    const id = await create(h, PER_MILESTONE);
    expect((await run(h, id)).state).toBe("human_review");
    expect(h.notifier.notices).toEqual(
      expect.arrayContaining([
        {
          taskId: id,
          level: "info",
          message: `Preview P1 of ${id} is recorded but not served: the background runner is not running. Start it: apptoria runner start`,
        },
      ]),
    );
  });

  it("takes the mode from the flag, else from the product's brain/factory.json, else auto", async () => {
    const h = await harness({
      handlers: handlers(1),
      repoFiles: { "brain/factory.json": `${JSON.stringify({ preview: { mode: "daily" } })}\n` },
    });
    const fromProduct = await h.orchestrator.createTask({
      text: "Add a helper",
      project: h.project,
    });
    expect(fromProduct.task.previews).toEqual({ mode: "daily" });
    const fromFlag = await h.orchestrator.createTask({
      text: "Add a helper",
      project: h.project,
      previews: { mode: "every_n_tasks", n: 3 },
    });
    expect(fromFlag.task.previews).toEqual({ mode: "every_n_tasks", n: 3 });
    await expect(
      h.orchestrator.createTask({
        text: "Add a helper",
        project: h.project,
        previews: { mode: "every_n_tasks" } as unknown as PreviewConfig,
      }),
    ).rejects.toThrow();
    const plain = await harness({ handlers: handlers(1) });
    const byKind = await plain.orchestrator.createTask({
      text: "Add a helper",
      project: plain.project,
      kind: "new_project",
    });
    // Milestone 8 item 35: auto for every kind, unless the config keeps the milestone 6 rule.
    expect(byKind.task.previews).toEqual({ mode: "auto" });
    const legacy = await harness({
      handlers: handlers(1),
      config: { ...testConfig(), previews: { defaultMode: "by_kind" } },
    });
    const legacyTask = await legacy.orchestrator.createTask({
      text: "Add a helper",
      project: legacy.project,
      kind: "new_project",
    });
    expect(legacyTask.task.previews).toEqual({ mode: "per_milestone" });
  });

  describe("O2: the handler never blocks", () => {
    it("writes the code note when the note step fails", async () => {
      const h = await harness({
        handlers: handlers(2, { previewNote: () => ({ structuredOutput: { wrong: true } }) }),
      });
      const id = await create(h, PER_MILESTONE);
      expect((await run(h, id)).state).toBe("human_review");
      for (const p of ["P1", "P2"]) {
        const preview = await previewOf(h, id, p);
        expect(preview.note.source).toBe("code");
        expect(preview.note.fallbackReason).toMatch(/^the note step failed/);
      }
      const note = (await h.runLog.readText(ref(h, id), "previews/P1/what-to-test.md")) ?? "";
      expect(note).toContain("Criterion 1 holds");
      expect((await runState(h, id)).lastFailure).toBeUndefined();
      const failures = ((await h.runLog.readText(ref(h, id), "failures.jsonl")) ?? "")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => FailureRecordSchema.parse(JSON.parse(l)));
      expect(failures.filter((f) => f.machine === "previewNote")).toHaveLength(2);
    });

    it("writes the code note when the machine's note fails the leak filter", async () => {
      const h = await harness({
        handlers: handlers(1, {
          previewNote: () => noteReply({ summary: "Written by claude-sonnet-5-5 for you." }),
        }),
      });
      const id = await create(h, PER_MILESTONE);
      expect((await run(h, id)).state).toBe("human_review");
      expect((await previewOf(h, id, "P1")).note.source).toBe("code");
      const note = (await h.runLog.readText(ref(h, id), "previews/P1/what-to-test.md")) ?? "";
      expect(note).not.toContain("claude-sonnet");
    });

    it("goes on when the store throws on create", async () => {
      const h = await harness({ handlers: handlers(2) });
      const store = h.previews;
      if (!store) throw new Error("no store");
      store.create = async () => {
        throw new Error("database is locked");
      };
      const id = await create(h, PER_MILESTONE);
      expect((await run(h, id)).state).toBe("human_review");
      expect(await transitions(h, id)).toEqual(
        expect.arrayContaining(["previewing->building", "previewing->reviewing"]),
      );
      const log = (await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "";
      expect(log).toContain("Preview not recorded: database is locked");
      expect(h.notifier.notices).toEqual(
        expect.arrayContaining([
          {
            taskId: id,
            level: "warn",
            message: `Preview of ${id} was not recorded: database is locked. The task continues.`,
          },
        ]),
      );
    });

    it("writes the code note when the budget is spent and moves to the next increment", async () => {
      const h = await harness({
        defaultCostUsd: 0,
        handlers: handlers(2, {}, [
          buildStep(passingFiles(1), { costUsd: 0.995 }),
          buildStep(passingFiles(2)),
        ]),
      });
      const id = await create(h, PER_MILESTONE, { budgetUsd: 1 });
      // The note gets the code fallback; the build of I2 then stops at the task budget.
      expect((await run(h, id)).state).toBe("blocked");
      expect(noteCalls(h)).toBe(0);
      const preview = await previewOf(h, id, "P1");
      expect(preview.note).toMatchObject({ source: "code" });
      expect(preview.note.fallbackReason).toMatch(/^no budget: Budget exhausted/);
      expect(await transitions(h, id)).toContain("previewing->building");
    });
  });

  describe("O3: re-entrancy", () => {
    it("finishes a row left in preparing and makes no second row", async () => {
      const dying = dyingRunLog((path) => path === "previews/P1/note/input.json");
      const h = await harness({ handlers: handlers(1), wrapRunLog: dying.wrap });
      const id = await create(h, PER_MILESTONE);
      await expect(run(h, id)).rejects.toThrow("simulated crash");
      expect((await rowsOf(h, id)).map((r) => r.status)).toEqual(["preparing"]);
      const next = reopen(h);
      expect((await run(next, id)).state).toBe("human_review");
      expect((await rowsOf(next, id)).map((r) => [r.previewId, r.status])).toEqual([
        ["P1", "requested"],
      ]);
      expect(noteCalls(h) + noteCalls(next)).toBe(1);
    });

    it("makes no second model call after the note was written", async () => {
      const dying = dyingRunLog((path) => path === "previews/P1/note/meta.json");
      const h = await harness({ handlers: handlers(1), wrapRunLog: dying.wrap });
      const id = await create(h, PER_MILESTONE);
      await expect(run(h, id)).rejects.toThrow("simulated crash");
      expect(noteCalls(h)).toBe(1);
      const next = reopen(h);
      expect((await run(next, id)).state).toBe("human_review");
      expect(noteCalls(next)).toBe(0);
      expect((await rowsOf(next, id)).map((r) => [r.previewId, r.status])).toEqual([
        ["P1", "requested"],
      ]);
    });

    const inPreviewing = (h: () => Harness, id: () => string) => async () =>
      (await stateOf(h(), id())) === "previewing";

    it("is idempotent between the run state and the move to the next increment", async () => {
      let h!: Harness;
      let id = "";
      const previewing = inPreviewing(
        () => h,
        () => id,
      );
      const dying = dyingRunLog(
        async (path, value) =>
          path === "run.json" &&
          (value as { incrementIndex?: number }).incrementIndex === 1 &&
          (await previewing()),
        { after: true },
      );
      h = await harness({ handlers: handlers(2), wrapRunLog: dying.wrap });
      id = await create(h, PER_MILESTONE);
      await expect(run(h, id)).rejects.toThrow("simulated crash");
      expect(await stateOf(h, id)).toBe("previewing");
      const next = reopen(h);
      expect((await run(next, id)).state).toBe("human_review");
      expect((await rowsOf(next, id)).map((r) => r.unitId)).toEqual(["I1", "I2"]);
      expect(noteCalls(h) + noteCalls(next)).toBe(2);
    });

    it("is idempotent between the run state and the move to review", async () => {
      let h!: Harness;
      let id = "";
      const previewing = inPreviewing(
        () => h,
        () => id,
      );
      const dying = dyingRunLog(
        async (path, value) =>
          path === "run.json" &&
          (value as { reviewRound?: number }).reviewRound === 1 &&
          (await previewing()),
        { after: true },
      );
      h = await harness({ handlers: handlers(1), wrapRunLog: dying.wrap });
      id = await create(h, PER_MILESTONE);
      await expect(run(h, id)).rejects.toThrow("simulated crash");
      const next = reopen(h);
      expect((await run(next, id)).state).toBe("human_review");
      expect(await transitions(next, id)).toContain("previewing->reviewing");
      expect((await runState(next, id)).reviewRound).toBe(1);
      expect(await rowsOf(next, id)).toHaveLength(1);
    });

    it("is idempotent between the run state and the move after a fix round with a request", async () => {
      let h!: Harness;
      let id = "";
      const previewing = inPreviewing(
        () => h,
        () => id,
      );
      const dying = dyingRunLog(
        async (path, value) =>
          path === "run.json" &&
          (value as { reviewRound?: number }).reviewRound === 3 &&
          (await previewing()),
        { after: true },
      );
      dying.control.armed = false;
      h = await harness({ handlers: handlers(1), wrapRunLog: dying.wrap });
      id = await create(h, { mode: "on_demand" });
      expect((await run(h, id)).state).toBe("human_review");
      expect(await rowsOf(h, id)).toHaveLength(0);
      await h.orchestrator.rejectChange(h.env.tenantId, id, {
        decidedBy: OPERATOR,
        comments: "Rename part1.",
      });
      const lock = await h.runLog.acquireLock(ref(h, id));
      expect(await h.orchestrator.requestPreview(h.env.tenantId, id, OPERATOR)).toMatchObject({
        status: "requested",
        reason: "running",
      });
      await lock?.release();
      dying.control.armed = true;
      await expect(run(h, id)).rejects.toThrow("simulated crash");
      const next = reopen(h);
      expect((await run(next, id)).state).toBe("human_review");
      const rows = await rowsOf(next, id);
      expect(rows.map((r) => [r.unitId, r.incrementId, r.trigger, r.requestedBy])).toEqual([
        ["R2", "I1", "on_demand", OPERATOR],
      ]);
      expect((await runState(next, id)).reviewRound).toBe(3);
    });
  });

  describe("O4: modes", () => {
    it("off makes no preview and no previewing transition", async () => {
      const h = await harness({ handlers: handlers(2) });
      const id = await create(h, { mode: "off" });
      expect((await run(h, id)).state).toBe("human_review");
      expect(await stateSequence(h, id)).not.toContain("previewing");
      expect(await rowsOf(h, id)).toHaveLength(0);
      expect(noteCalls(h)).toBe(0);
    });

    it("on_demand makes one only after requestPreview", async () => {
      const h = await harness({ handlers: handlers(2) });
      const id = await create(h, { mode: "on_demand" });
      const parked = await run(
        h,
        id,
        (r) => r.state === "building" && r.task.id === id && r.note === "increment I1 green",
      );
      expect(parked.state).toBe("building");
      expect(await rowsOf(h, id)).toHaveLength(0);
      const result = await h.orchestrator.requestPreview(h.env.tenantId, id, OPERATOR);
      expect(result).toMatchObject({ status: "recorded", unitId: "I1", incrementId: "I1" });
      expect((await run(h, id)).state).toBe("human_review");
      const rows = await rowsOf(h, id);
      expect(rows.map((r) => [r.previewId, r.unitId, r.trigger, r.requestedBy])).toEqual([
        ["P1", "I1", "on_demand", OPERATOR],
      ]);
      expect(await readJson(h, id, "previews/request.used.json")).toMatchObject({
        requestedBy: OPERATOR,
      });
    });

    it("daily makes one for the first verified increment of a day, then one after midnight", async () => {
      let clock = new Date(2026, 11, 8, 10, 0, 0);
      const h = await harness({ handlers: handlers(3), now: () => clock });
      const id = await create(h, { mode: "daily" });
      await h.orchestrator.run(h.env.tenantId, id, {
        shouldContinue: (r) => {
          if (r.state === "building" && r.note === "increment I2 green") {
            clock = new Date(2026, 11, 9, 0, 0, 30);
          }
          return true;
        },
      });
      expect(await stateOf(h, id)).toBe("human_review");
      const rows = await rowsOf(h, id);
      expect(rows.map((r) => [r.previewId, r.unitId, r.trigger])).toEqual([
        ["P1", "I1", "daily"],
        ["P2", "I3", "daily"],
      ]);
      expect((await previewOf(h, id, "P2")).label).toContain("2026-12-09");
    });

    it("every_n_tasks with n = 2 previews the last increment of the second task only", async () => {
      const h = await harness({ handlers: handlers(1) });
      const first = await create(h, { mode: "every_n_tasks", n: 2 });
      expect((await run(h, first)).state).toBe("human_review");
      expect(await rowsOf(h, first)).toHaveLength(0);
      expect((await runState(h, first)).previewCounted).toBe(true);
      const second = await create(h, { mode: "every_n_tasks", n: 2 });
      expect((await run(h, second)).state).toBe("human_review");
      expect((await rowsOf(h, second)).map((r) => [r.unitId, r.trigger])).toEqual([
        ["I1", "every_n_tasks"],
      ]);
      // The counter was set to 0 by the preview.
      expect(
        await h.previews?.bumpProjectCounter({ tenantId: h.env.tenantId, projectId: "demo" }),
      ).toBe(1);
    });

    it("per_milestone skips an increment that is not usable", async () => {
      const plan = spec(2);
      const increments = plan.increments.map((inc, i) => ({ ...inc, usable: i !== 0 }));
      const h = await harness({
        handlers: handlers(2, {
          "supervisor:plan": () => ({ structuredOutput: { ...plan, increments } }),
        }),
      });
      const id = await create(h, PER_MILESTONE);
      expect((await run(h, id)).state).toBe("human_review");
      expect((await rowsOf(h, id)).map((r) => [r.previewId, r.unitId])).toEqual([["P1", "I2"]]);
    });
  });

  describe("O5: switches", () => {
    it("previews.enabled false makes no preview in any mode, with or without a request", async () => {
      const h = await harness({
        handlers: handlers(1),
        config: { ...testConfig(), previews: { enabled: false } },
      });
      const id = await create(h, PER_MILESTONE);
      await h.runLog.writeJson(
        ref(h, id),
        "previews/request.json",
        {
          schemaVersion: 1,
          taskId: id,
          requestedBy: OPERATOR,
          requestedAt: new Date().toISOString(),
        },
        "internal",
      );
      expect((await run(h, id)).state).toBe("human_review");
      expect(await stateSequence(h, id)).not.toContain("previewing");
      expect(await rowsOf(h, id)).toHaveLength(0);
      expect(await h.orchestrator.requestPreview(h.env.tenantId, id, OPERATOR)).toMatchObject({
        status: "refused",
        reason: "previews_off",
      });
    });

    it("APPTORIA_PREVIEWS=off makes no preview in any mode, with or without a request", async () => {
      const h = await harness({ handlers: handlers(1) });
      h.env.previewsOff = true;
      const id = await create(h, { mode: "on_demand" });
      await h.runLog.writeJson(
        ref(h, id),
        "previews/request.json",
        {
          schemaVersion: 1,
          taskId: id,
          requestedBy: OPERATOR,
          requestedAt: new Date().toISOString(),
        },
        "internal",
      );
      expect((await run(h, id)).state).toBe("human_review");
      expect(await rowsOf(h, id)).toHaveLength(0);
      expect(await h.orchestrator.requestPreview(h.env.tenantId, id, OPERATOR)).toMatchObject({
        status: "refused",
        reason: "previews_off",
      });
    });
  });

  describe("O6: requestPreview", () => {
    it("records a preview in the foreground at human_review for the newest verified commit, a fix round included", async () => {
      const h = await harness({ handlers: handlers(1) });
      const id = await create(h, { mode: "off" });
      expect(await h.orchestrator.requestPreview(h.env.tenantId, id, OPERATOR)).toMatchObject({
        status: "requested",
        reason: "no_verified",
      });
      expect((await run(h, id)).state).toBe("human_review");
      await h.orchestrator.rejectChange(h.env.tenantId, id, {
        decidedBy: OPERATOR,
        comments: "Rename part1.",
      });
      expect((await run(h, id)).state).toBe("human_review");
      // The Operator's change request answers review round 1, so the fix unit is R2.
      const fix = await reportOf(h, id, "R2");
      const result = await h.orchestrator.requestPreview(h.env.tenantId, id, OPERATOR);
      expect(result).toMatchObject({
        status: "recorded",
        unitId: "R2",
        incrementId: "I1",
        sha: fix.headSha,
      });
      const rows = await rowsOf(h, id);
      // The first request waited for I1; the second one is made at once for the fix round.
      expect(rows.map((r) => [r.previewId, r.unitId, r.trigger, r.status])).toEqual([
        ["P1", "I1", "on_demand", "requested"],
        ["P2", "R2", "on_demand", "requested"],
      ]);
      expect(rows[1]?.commitSha).toBe(fix.headSha);
      expect(await stateOf(h, id)).toBe("human_review");
      expect((await previewOf(h, id, "P2")).requestedBy).toBe(OPERATOR);
    });

    it("leaves the request for the next verified unit while a worker runs the task", async () => {
      const h = await harness({ handlers: handlers(2) });
      const id = await create(h, { mode: "on_demand" });
      expect((await run(h, id, (r) => r.state === "building")).state).toBe("building");
      const lock = await h.runLog.acquireLock(ref(h, id));
      expect(await h.orchestrator.requestPreview(h.env.tenantId, id, OPERATOR)).toMatchObject({
        status: "requested",
        reason: "running",
        state: "building",
      });
      await lock?.release();
      expect(await rowsOf(h, id)).toHaveLength(0);
      expect((await run(h, id)).state).toBe("human_review");
      expect((await rowsOf(h, id)).map((r) => [r.unitId, r.trigger])).toEqual([
        ["I1", "on_demand"],
      ]);
      expect(await readJson(h, id, "previews/request.used.json")).toBeDefined();
    });

    it("refuses a finished task", async () => {
      const h = await harness({ handlers: handlers(1) });
      const id = await create(h, PER_MILESTONE);
      await h.orchestrator.cancel(h.env.tenantId, id, OPERATOR);
      expect(await h.orchestrator.requestPreview(h.env.tenantId, id, OPERATOR)).toEqual({
        status: "refused",
        reason: "finished",
        state: "cancelled",
      });
    });
  });

  describe("O11: cleanup", () => {
    it("a cancel sets every preview to desired removed and removes rows without a worktree", async () => {
      const h = await harness({ handlers: handlers(2) });
      const id = await create(h, PER_MILESTONE);
      expect((await run(h, id)).state).toBe("human_review");
      await h.previews?.update(
        ref(h, id),
        "P2",
        { status: "requested" },
        {
          status: "stopped",
          worktree: true,
        },
      );
      await h.orchestrator.cancel(h.env.tenantId, id, OPERATOR);
      const rows = await rowsOf(h, id);
      expect(rows.map((r) => [r.previewId, r.status, r.desired, r.reason])).toEqual([
        ["P1", "removed", "removed", "cancelled"],
        ["P2", "stopped", "removed", "cancelled"],
      ]);
      expect(rows[0]?.removedAt).toBeDefined();
    });

    it("a merge removes the previews and learning records one failure per failed preview", async () => {
      // Copy changes only, so the risk is low and the task merges on its own.
      const copy = (n: number) => ({
        [`src/components/Part${n}.tsx`]: `export function Part${n}() {\n  return <p>Part ${n}</p>;\n}\n`,
        [`test/part${n}.test.mjs`]:
          'import test from "node:test";\nimport assert from "node:assert";\ntest("part", () => assert.ok(true));\n',
      });
      const h = await harness({
        handlers: handlers(2, {}, [buildStep(copy(1)), buildStep(copy(2))]),
        config: autoMergeConfig(),
        failures: true,
      });
      const id = await create(h, PER_MILESTONE);
      expect((await run(h, id, (r) => r.state === "reviewing")).state).toBe("reviewing");
      await h.previews?.update(
        ref(h, id),
        "P1",
        { status: "requested" },
        {
          status: "failed",
          desired: "stopped",
          reason: "not_ready",
          detail: "the app did not answer in 120 s\nlast line",
        },
      );
      expect((await run(h, id)).state).toBe("done");
      const rows = await rowsOf(h, id);
      expect(rows.map((r) => [r.previewId, r.status, r.desired])).toEqual([
        ["P1", "removed", "removed"],
        ["P2", "removed", "removed"],
      ]);
      expect(rows[0]?.failureRecorded).toBe(true);
      const records = ((await h.runLog.readText(ref(h, id), "failures.jsonl")) ?? "")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => FailureRecordSchema.parse(JSON.parse(l)))
        .filter((r) => r.kind === "preview_failed");
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({
        code: "not_ready",
        class: "guidance",
        classRule: "G6",
        summary: "Preview P1 did not start (not_ready): the app did not answer in 120 s",
      });
      expect(await h.failures?.list(h.env.tenantId, { projectId: "demo" })).toEqual(
        expect.arrayContaining([expect.objectContaining({ kind: "preview_failed" })]),
      );
    });
  });

  it("O12: unblock from previewing goes to verifying, reuses the report, and makes no second preview", async () => {
    let h!: Harness;
    let id = "";
    // The process dies after the preview was recorded and before the run state moved on.
    const dying = dyingRunLog(
      async (path, value) =>
        path === "run.json" &&
        (value as { incrementIndex?: number }).incrementIndex === 1 &&
        (await stateOf(h, id)) === "previewing",
    );
    h = await harness({ handlers: handlers(2), wrapRunLog: dying.wrap });
    id = await create(h, PER_MILESTONE);
    await expect(run(h, id)).rejects.toThrow("simulated crash");
    const next = reopen(h);
    // The runner's crash limit blocks the task where it stopped.
    await next.orchestrator.blockByFactory(next.env.tenantId, id, "stopped unexpectedly", {
      crashLimit: { abandons: 3 },
    });
    expect((await runState(next, id)).blockedFrom).toBe("previewing");
    expect((await rowsOf(next, id)).map((r) => [r.unitId, r.status])).toEqual([
      ["I1", "requested"],
    ]);
    await next.orchestrator.unblock(next.env.tenantId, id);
    expect(await stateOf(next, id)).toBe("verifying");
    expect((await run(next, id)).state).toBe("human_review");
    const moves = await transitions(next, id);
    expect(moves).toContain("blocked->verifying");
    expect(moves[moves.indexOf("blocked->verifying") + 1]).toBe("verifying->building");
    expect((await rowsOf(next, id)).map((r) => r.unitId)).toEqual(["I1", "I2"]);
    expect(await readJson(next, id, "03-verify/I1-a2/ci-report.json")).toBeUndefined();
  });
});
