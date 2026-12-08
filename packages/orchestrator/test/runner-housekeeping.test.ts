import type { TaskRecord } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsRunLog } from "../../adapters/src/index.js";
import {
  ANSWER_REMINDER_KIND,
  checkStaleWaits,
  every,
  HOUR_MS,
  Housekeeping,
  type HousekeepingJob,
  runLoop,
  type StaleWaitDeps,
} from "../src/index.js";
import { removeTemp, tempDir } from "./helpers.js";
import { makeRunnerHarness, type RunnerHarness } from "./runner-helpers.js";

const DAY_MS = 24 * HOUR_MS;

let h: RunnerHarness;
let runsDir: string;

beforeEach(async () => {
  h = await makeRunnerHarness();
  runsDir = tempDir("apptoria-housekeeping-");
});

afterEach(async () => {
  await h.close();
  removeTemp(runsDir);
});

/** A job whose runs end when the test says so. */
function controlledJob(name: string, isDue: HousekeepingJob["isDue"]) {
  const runs: { end: (error?: Error) => void }[] = [];
  const job: HousekeepingJob = {
    name,
    isDue,
    run: () =>
      new Promise<string | undefined>((resolve, reject) => {
        runs.push({ end: (error) => (error ? reject(error) : resolve(`${name} done`)) });
      }),
  };
  return { job, runs };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

describe("housekeeping scheduler (R8)", () => {
  it("a backup-style job is due after 24 hours and never runs twice at once", async () => {
    // Due when the newest complete backup is older than 24 hours (design 5.8).
    let newestBackupAt: number | undefined;
    const backup = controlledJob(
      "daily backup",
      (now) => newestBackupAt === undefined || now.getTime() - newestBackupAt >= DAY_MS,
    );
    const hk = new Housekeeping([backup.job], { clock: h.clock, log: (l) => h.logs.push(l) });

    expect(await hk.tick()).toBe("daily backup");
    expect(hk.running).toBe("daily backup");
    // Still running an hour later: not started again.
    h.clock.advance(HOUR_MS);
    expect(await hk.tick()).toBeUndefined();
    expect(backup.runs).toHaveLength(1);

    newestBackupAt = h.clock.now().getTime();
    backup.runs[0]?.end();
    await hk.idle();
    expect(hk.running).toBeUndefined();
    expect(h.logs).toContain("Housekeeping daily backup: daily backup done");

    // Not due until 24 hours after the newest backup.
    h.clock.advance(DAY_MS - 1);
    expect(await hk.tick()).toBeUndefined();
    h.clock.advance(1);
    expect(await hk.tick()).toBe("daily backup");
    expect(backup.runs).toHaveLength(2);
    backup.runs[1]?.end(new Error("disk full"));
    await hk.idle();
    expect(h.logs).toContain("Housekeeping daily backup failed: disk full");
  });

  it("runs one job at a time and the others wait their turn", async () => {
    const a = controlledJob("a", every(HOUR_MS));
    const b = controlledJob("b", every(HOUR_MS));
    const hk = new Housekeeping([a.job, b.job], { clock: h.clock });
    expect(await hk.tick()).toBe("a");
    expect(await hk.tick()).toBeUndefined();
    a.runs[0]?.end();
    await hk.idle();
    expect(await hk.tick()).toBe("b");
    b.runs[0]?.end();
    await hk.idle();
    // Both ran within the hour: neither is due again yet.
    expect(await hk.tick()).toBeUndefined();
    h.clock.advance(HOUR_MS);
    expect(await hk.tick()).toBe("a");
    a.runs[1]?.end();
    await hk.idle();
  });

  it("a due check that throws is logged and skipped", async () => {
    const hk = new Housekeeping(
      [
        {
          name: "broken",
          isDue: () => {
            throw new Error("no folder");
          },
          run: async () => undefined,
        },
      ],
      { clock: h.clock, log: (l) => h.logs.push(l) },
    );
    expect(await hk.tick()).toBeUndefined();
    expect(h.logs).toEqual(["Housekeeping broken: could not check whether it is due: no folder"]);
  });

  it("the loop starts a due job each tick and waits for it before the runner stops", async () => {
    const job = controlledJob("hourly", every(HOUR_MS));
    const hk = new Housekeeping([job.job], { clock: h.clock });
    h.deps.housekeeping = hk;
    await h.tick();
    expect(job.runs).toHaveLength(1);
    await h.tick();
    expect(job.runs).toHaveLength(1);

    let stopped = false;
    const loop = runLoop(h.deps, { once: true, state: h.state }).then(() => {
      stopped = true;
    });
    await settle();
    await settle();
    expect(stopped).toBe(false);
    job.runs[0]?.end();
    await loop;
    expect(stopped).toBe(true);
  });
});

describe("stale waits (R8)", () => {
  function deps(): StaleWaitDeps {
    return {
      tenantId: "local",
      store: h.store,
      runLog: new FsRunLog({ runsDir }),
      notifier: h.notifier,
      clock: h.clock,
      orchestrator: h.deps.orchestrator,
      limits: { answerReminderDays: 7, answerBlockDays: 14 },
      hints: (record: TaskRecord) => [`Answer: apptoria answer ${record.task.id}`],
    };
  }

  async function reminderEvents(id: string) {
    const text = await new FsRunLog({ runsDir }).readText(
      { tenantId: "local", taskId: id },
      "events.jsonl",
    );
    return (text ?? "")
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l))
      .filter((e) => e.type === "notice" && e.data?.kind === ANSWER_REMINDER_KIND);
  }

  it("reminds once at 7 days and blocks at 14", async () => {
    const id = await h.task("awaiting_answers");
    const other = await h.task("building");

    h.clock.advance(7 * DAY_MS - HOUR_MS);
    expect(await checkStaleWaits(deps())).toEqual({ reminded: [], blocked: [] });

    h.clock.advance(HOUR_MS);
    expect(await checkStaleWaits(deps())).toEqual({ reminded: [id], blocked: [] });
    expect(h.notifier.notices).toEqual([
      {
        taskId: id,
        level: "warn",
        message: `${id} answer reminder: the questionnaire has waited 7 days; the task is blocked after 14 days. Answer: apptoria answer ${id}`,
      },
    ]);
    expect(await reminderEvents(id)).toHaveLength(1);

    // Hourly checks after the reminder send nothing more.
    for (let i = 0; i < 24; i++) {
      h.clock.advance(HOUR_MS);
      expect(await checkStaleWaits(deps())).toEqual({ reminded: [], blocked: [] });
    }
    expect(h.notifier.notices).toHaveLength(1);
    expect(await reminderEvents(id)).toHaveLength(1);

    h.clock.advance(14 * DAY_MS);
    expect(await checkStaleWaits(deps())).toEqual({ reminded: [], blocked: [id] });
    expect(h.blocks).toEqual([{ taskId: id, note: "Questionnaire unanswered for 14 days" }]);
    expect((await h.store.get("local", id))?.state).toBe("blocked");
    expect((await h.store.get("local", other))?.state).toBe("building");
    // A blocked task is no longer a wait.
    expect(await checkStaleWaits(deps())).toEqual({ reminded: [], blocked: [] });
  });

  it("a new wait after answers gets its own reminder", async () => {
    const id = await h.task("awaiting_answers");
    h.clock.advance(7 * DAY_MS);
    expect((await checkStaleWaits(deps())).reminded).toEqual([id]);

    // Answered, then a second questionnaire: the wait starts again.
    h.clock.advance(1);
    await h.store.transition("local", id, "awaiting_answers", "analyzing");
    await h.store.transition("local", id, "analyzing", "awaiting_answers");
    h.clock.advance(DAY_MS);
    expect((await checkStaleWaits(deps())).reminded).toEqual([]);
    h.clock.advance(6 * DAY_MS);
    expect((await checkStaleWaits(deps())).reminded).toEqual([id]);
    expect(await reminderEvents(id)).toHaveLength(2);
  });
});
