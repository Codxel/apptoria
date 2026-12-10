import type { TaskRecord } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandlers } from "../../adapters/src/index.js";
import {
  buildStep,
  type Harness,
  makeHarness,
  passingFiles,
  simpleHandlers,
  spec,
} from "./helpers.js";

/**
 * Milestone 8 item 35 (decision 0029): the default preview mode `auto`. A task that changes UI
 * gets a preview after every second part and after the last part; a task without UI gets none.
 */

/** Part 1 adds a page, so the task changes UI from its first part on. */
const uiFiles = (n: number) =>
  n === 1
    ? { ...passingFiles(n), "public/index.html": "<!doctype html><title>Greeting</title>\n" }
    : passingFiles(n);

function handlers(increments: number, ui: boolean): FakeHandlers {
  return {
    ...simpleHandlers(
      Array.from({ length: increments + 2 }, (_, i) =>
        buildStep(ui ? uiFiles(i + 1) : passingFiles(i + 1)),
      ),
    ),
    "supervisor:plan": () => ({ structuredOutput: spec(increments) }),
  };
}

const run = (h: Harness, id: string) => h.orchestrator.run(h.env.tenantId, id);

async function transitions(h: Harness, id: string): Promise<string[]> {
  return (await h.store.events(h.env.tenantId, id)).map((e) => `${e.from ?? ""}->${e.to}`);
}

const rowsOf = async (h: Harness, id: string) =>
  (await h.previews?.list(h.env.tenantId, { taskId: id })) ?? [];

describe("automatic previews (milestone 8 item 35)", { timeout: 240_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });
  async function scenario(increments: number, ui: boolean) {
    const h = await makeHarness({ handlers: handlers(increments, ui) });
    harnesses.push(h);
    const created = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
    });
    expect(created.task.previews).toEqual({ mode: "auto" });
    const id = created.task.id;
    const end: TaskRecord = await run(h, id);
    return { h, id, end };
  }

  it("a three part task with UI pauses for a preview after part 2 and at the end", async () => {
    const { h, id, end } = await scenario(3, true);
    expect(end.state).toBe("human_review");
    const moves = await transitions(h, id);
    expect(moves.filter((m) => m === "verifying->previewing")).toHaveLength(2);
    expect(moves).toEqual(
      expect.arrayContaining(["previewing->building", "previewing->reviewing"]),
    );
    const rows = await rowsOf(h, id);
    expect(rows.map((r) => [r.previewId, r.unitId, r.trigger])).toEqual([
      ["P1", "I2", "auto"],
      ["P2", "I3", "auto"],
    ]);
    expect(h.runner.requests.filter((r) => r.machine === "previewNote")).toHaveLength(2);
  });

  it("a one part task with UI gets one preview, at the end", async () => {
    const { h, id, end } = await scenario(1, true);
    expect(end.state).toBe("human_review");
    const rows = await rowsOf(h, id);
    expect(rows.map((r) => [r.previewId, r.unitId, r.trigger])).toEqual([["P1", "I1", "auto"]]);
    expect(await transitions(h, id)).toEqual(
      expect.arrayContaining(["verifying->previewing", "previewing->reviewing"]),
    );
  });

  it("a task with no UI gets no preview", async () => {
    const { h, id, end } = await scenario(3, false);
    expect(end.state).toBe("human_review");
    expect(await rowsOf(h, id)).toEqual([]);
    expect((await transitions(h, id)).some((m) => m.includes("previewing"))).toBe(false);
    expect(h.runner.requests.some((r) => r.machine === "previewNote")).toBe(false);
  });
});
