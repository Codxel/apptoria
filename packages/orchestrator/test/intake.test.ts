import { type IntakeItem, intakeUpdate, TaskSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { acknowledgeIntake, IntakeRefusedError } from "../src/index.js";
import {
  buildStep,
  COPY_CHANGE_FILES,
  type Harness,
  makeHarness,
  OPUS,
  readJson,
  simpleHandlers,
} from "./helpers.js";
import { MemoryIntakeChannel } from "./memory-intake-channel.js";

/** O19: the intake channel (milestone 5 design 10). */

function item(extra: Partial<IntakeItem> = {}): IntakeItem {
  return {
    source: "github_issue",
    externalId: "42",
    projectId: "demo",
    text: "The welcome text has a typo.",
    title: "Typo on the home page",
    requestedBy: "octo-user",
    url: "https://github.com/acme/demo/issues/42",
    receivedAt: "2026-12-07T10:00:00.000Z",
    ...extra,
  };
}

describe("intake (milestone 5 WP9)", { timeout: 120_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("O19: creates a task once per external id, refuses an unknown project, and sentry is a bugfix", async () => {
    h = await makeHarness({
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
      ledger: true,
      intake: { channels: [] },
    });
    const first = await h.orchestrator.intake(item());
    expect(first.status).toBe("created");
    const record = await h.store.get(h.env.tenantId, first.taskId);
    expect(record?.task).toMatchObject({ source: "github_issue", requestedBy: "octo-user" });
    expect(record?.dispatch).toBe("runner");
    expect(record?.state).toBe("queued");
    const input = (await readJson(h, first.taskId, "intake/input.json")) as Record<string, unknown>;
    expect(input).toMatchObject({
      source: "github_issue",
      external: { id: "42", url: "https://github.com/acme/demo/issues/42" },
      requestedBy: "octo-user",
    });
    expect(String(input.text)).toContain("Typo on the home page");
    expect(TaskSchema.parse(await readJson(h, first.taskId, "task.json")).source).toBe(
      "github_issue",
    );

    // The same item again: the same task, no second one.
    expect(await h.orchestrator.intake(item({ text: "Again." }))).toEqual({
      status: "existing",
      taskId: first.taskId,
    });
    expect(await h.store.list(h.env.tenantId)).toHaveLength(1);

    // The same id from another source is another item.
    const sentry = await h.orchestrator.intake(item({ source: "sentry", kind: undefined }));
    expect(sentry.status).toBe("created");
    expect((await h.store.get(h.env.tenantId, sentry.taskId))?.task.kind).toBe("bugfix");
    const explicit = await h.orchestrator.intake(
      item({ source: "sentry", externalId: "43", kind: "chore" }),
    );
    expect((await h.store.get(h.env.tenantId, explicit.taskId))?.task.kind).toBe("chore");

    await expect(
      h.orchestrator.intake(item({ externalId: "44", projectId: "nope" })),
    ).rejects.toThrow(IntakeRefusedError);
    await expect(h.orchestrator.intake(item({ externalId: "" }))).rejects.toThrow(
      /Invalid intake item/,
    );
    expect(await h.projects.get({ tenantId: h.env.tenantId, projectId: "nope" })).toBeUndefined();
    expect(await h.store.list(h.env.tenantId)).toHaveLength(3);
  });

  it("O19: pollIntake advances the cursor, skips refused items, and acknowledges", async () => {
    const channel = new MemoryIntakeChannel("github_issue");
    h = await makeHarness({
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
      ledger: true,
      intake: { channels: [channel] },
    });
    channel.push(
      item(),
      item({ externalId: "50", projectId: "unknown" }),
      item({ externalId: "51" }),
    );
    const first = await h.orchestrator.pollIntake();
    expect(first.created).toHaveLength(2);
    expect(first.existing).toEqual([]);
    expect(first.refused).toEqual([
      expect.objectContaining({ source: "github_issue", externalId: "50" }),
    ]);
    expect(channel.polls).toEqual([{ limit: 20 }]);
    expect(channel.acks.map((a) => a.update.kind)).toEqual(["accepted", "accepted"]);
    expect(channel.acks[0]?.update.message).toBe(
      `We received this request as task ${first.created[0]} and will start on it soon.`,
    );

    // The next poll starts after the batch: nothing new, nothing created twice.
    const second = await h.orchestrator.pollIntake();
    expect(second).toEqual({ created: [], existing: [], refused: [] });
    expect(channel.polls[1]).toEqual({ cursor: "3", limit: 20 });
    channel.push(item({ externalId: "52", language: "es" }));
    const third = await h.orchestrator.pollIntake();
    expect(third.created).toHaveLength(1);
    expect(channel.acks.at(-1)?.update.message).toMatch(/^Recibimos este pedido como la tarea T-/);
    expect(await h.store.list(h.env.tenantId)).toHaveLength(3);
  });

  it("O19: an acknowledgement with a model name in it is stopped by the leak filter", async () => {
    const channel = new MemoryIntakeChannel("github_issue");
    const target = { source: "github_issue" as const, externalId: "42", projectId: "demo" };
    const bad = { kind: "done" as const, taskId: "T-0001", message: `Built by ${OPUS}.` };
    expect(await acknowledgeIntake({ internalTerms: [OPUS] }, channel, target, bad)).toBe(false);
    expect(channel.acks).toEqual([]);
    const good = intakeUpdate("done", "T-0001", "en");
    expect(await acknowledgeIntake({ internalTerms: [OPUS] }, channel, target, good)).toBe(true);
    expect(channel.acks).toHaveLength(1);
  });

  it("pollIntake with no channels does nothing", async () => {
    h = await makeHarness({ handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)) });
    expect(h.orchestrator.intakeChannels).toEqual([]);
    expect(await h.orchestrator.pollIntake()).toEqual({ created: [], existing: [], refused: [] });
  });
});
