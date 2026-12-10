import { TaskSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildStep,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  simpleHandlers,
  spec,
  startTask,
} from "./helpers.js";

/** Milestone 8 item 32: the title follows the approved plan. */
describe("display title from the plan (milestone 8 item 32)", { timeout: 120_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("an automatically approved plan with another goal sets displayTitle and keeps the title", async () => {
    h = await makeHarness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        "supervisor:plan": () => ({
          structuredOutput: spec(1, { goal: "A greeting helper that says hello in the app" }),
        }),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    const stored = await h.store.get(h.env.tenantId, id);
    expect(stored?.task.displayTitle).toBe("A greeting helper that says hello in the app");
    expect(stored?.task.title).not.toBe(stored?.task.displayTitle);
    // The run folder copy and the branch keep the original title.
    const taskJson = TaskSchema.parse(await readJson(h, id, "task.json"));
    expect(taskJson.displayTitle).toBeUndefined();
    expect(taskJson.title).toBe(stored?.task.title);
    const run = (await readJson(h, id, "run.json")) as { workspace?: { branch: string } };
    expect(run.workspace?.branch).not.toContain("hello-in-the-app");
    const log =
      (await h.runLog.readText({ tenantId: h.env.tenantId, taskId: id }, "events.jsonl")) ?? "";
    expect(log).toContain(
      "Title shown from the plan: A greeting helper that says hello in the app",
    );
  });

  it("a plan whose goal is the title sets nothing", async () => {
    h = await makeHarness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        "supervisor:plan": () => ({
          structuredOutput: spec(1, { goal: "Add a greeting helper." }),
        }),
      },
    });
    const { id } = await startTask(h, "Add a greeting helper");
    const stored = await h.store.get(h.env.tenantId, id);
    expect(stored?.task.title).toBe("Add a greeting helper");
    expect(stored?.task.displayTitle).toBeUndefined();
  });
});
