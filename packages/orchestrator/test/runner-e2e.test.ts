import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeHandler,
  InProcessTaskRunner,
  localLiveness,
  SqliteRunnerRegistry,
  SystemClock,
} from "../../adapters/src/index.js";
import { isRunnable, runLoop, runnerSettings } from "../src/index.js";
import {
  analysis,
  buildStep,
  type Harness,
  makeHarness,
  makeProductRepo,
  passingFiles,
  point,
  question,
  simpleHandlers,
} from "./helpers.js";

const AMBIGUOUS = "T-0003";

describe("runner e2e in one process (R9)", () => {
  let h: Harness | undefined;
  let registry: SqliteRunnerRegistry | undefined;

  afterEach(async () => {
    await registry?.close();
    await h?.dispose();
    h = undefined;
    registry = undefined;
  });

  it("runs three tasks for two repos: two wait at human_review, the ambiguous one waits for answers", {
    timeout: 120_000,
  }, async () => {
    const base = simpleHandlers(buildStep(passingFiles(1)));
    const plain = base["supervisor:analyze"] as FakeHandler;
    h = await makeHarness({
      handlers: {
        ...base,
        "supervisor:analyze": (req, i) =>
          req.taskId === AMBIGUOUS
            ? {
                structuredOutput: analysis(
                  [
                    point("P1", { source: { kind: "user", quote: "greeting helper" } }),
                    point("P2", { resolution: "", source: { kind: "question", questionId: "Q1" } }),
                  ],
                  [question("Q1", ["P2"])],
                ),
              }
            : plain(req, i),
      },
    });
    const harness = h;
    const second = await harness.projects.upsert({
      tenantId: harness.env.tenantId,
      projectId: "two",
      location: makeProductRepo(join(harness.base, "two")),
    });
    const projects = [harness.project, second, harness.project];
    const ids: string[] = [];
    for (const project of projects) {
      const { task } = await harness.orchestrator.createTask({
        text: "Add a greeting helper",
        project,
      });
      await harness.store.enqueue(harness.env.tenantId, task.id);
      ids.push(task.id);
    }
    expect(ids[2]).toBe(AMBIGUOUS);

    registry = new SqliteRunnerRegistry({ path: harness.env.dbPath });
    const liveness = localLiveness();
    await registry.register(
      {
        runnerId: "r-e2e",
        tenantId: harness.env.tenantId,
        host: liveness.host,
        pid: process.pid,
        build: "test",
        slots: 3,
      },
      () => true,
    );
    const settings = { ...runnerSettings(harness.config), pollMs: 20 };
    const logs: string[] = [];
    const reason = await runLoop(
      {
        tenantId: harness.env.tenantId,
        runnerId: "r-e2e",
        host: liveness.host,
        queue: harness.store,
        store: harness.store,
        registry,
        runner: new InProcessTaskRunner({
          queue: harness.store,
          run: (tenantId, taskId, options) => harness.orchestrator.run(tenantId, taskId, options),
          isRunnable,
        }),
        notifier: harness.notifier,
        clock: new SystemClock(),
        orchestrator: harness.orchestrator,
        settings,
        liveness: (now) => localLiveness(now),
        log: (line) => logs.push(line),
      },
      { once: true },
    );
    expect(reason).toBe("idle");

    const states = await Promise.all(
      ids.map(async (id) => (await harness.store.get(harness.env.tenantId, id))?.state),
    );
    expect(states, logs.join("\n")).toEqual(["human_review", "human_review", "awaiting_answers"]);
    // One settle notice per task from the loop (the orchestrator sends its own notices too).
    ids.forEach((id, i) => {
      const settled = harness.notifier.notices.filter((n) =>
        n.message.startsWith(`${id} is ${states[i]}`),
      );
      expect(settled, id).toHaveLength(1);
    });

    // The lease history: at least two leases overlapped, never more than three.
    const db = new DatabaseSync(harness.env.dbPath);
    const leases = db
      .prepare("SELECT claimed_at, released_at, outcome FROM task_leases ORDER BY claimed_at")
      .all() as { claimed_at: string; released_at: string | null; outcome: string }[];
    db.close();
    expect(leases.length).toBeGreaterThanOrEqual(3);
    expect(leases.every((l) => l.released_at !== null && l.outcome === "settled")).toBe(true);
    const edges = leases.flatMap((l) => [
      { at: l.claimed_at, delta: 1 },
      { at: l.released_at as string, delta: -1 },
    ]);
    edges.sort((a, b) => a.at.localeCompare(b.at) || a.delta - b.delta);
    let open = 0;
    let peak = 0;
    for (const edge of edges) {
      open += edge.delta;
      peak = Math.max(peak, open);
    }
    expect(peak).toBeGreaterThanOrEqual(2);
    expect(peak).toBeLessThanOrEqual(3);
    expect(await registry.live(harness.env.tenantId, () => false)).toBeUndefined();
  });
});

describe("orchestrator.blockByFactory", () => {
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("blocks from the current state with the note, once", async () => {
    h = await makeHarness({ handlers: simpleHandlers(buildStep(passingFiles(1))) });
    const { task } = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
    });
    const blocked = await h.orchestrator.blockByFactory(h.env.tenantId, task.id, "Stopped twice");
    expect(blocked).toMatchObject({ state: "blocked", note: "Stopped twice" });
    expect(h.notifier.notices).toContainEqual({
      taskId: task.id,
      level: "blocked",
      message: "Stopped twice",
    });
    const again = await h.orchestrator.blockByFactory(h.env.tenantId, task.id, "Other note");
    expect(again.note).toBe("Stopped twice");
  });
});
