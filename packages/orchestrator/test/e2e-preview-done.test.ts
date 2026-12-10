import { existsSync, readdirSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { join } from "node:path";
import {
  assertClientSafe,
  CiReportSchema,
  type PreviewRow,
  previewSettings,
  RunStateSchema,
  type TaskRecord,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { isPortFree, LocalPreviewHost, localLiveness } from "../../adapters/src/index.js";
import { SEED_JS, SERVER_JS } from "../../adapters/test/preview-repo.js";
import { PreviewSupervisor } from "../src/index.js";
import {
  buildStep,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  ref,
  simpleHandlers,
  spec,
} from "./helpers.js";
import { PREVIEW_PACKAGE_JSON } from "./preview-helpers.js";

/**
 * Milestone 6 test O1, the Done criterion (design 16): "A three-increment task with
 * per_milestone produces three usable URLs (P1, P2, P3) and a comment on P2 reaches the
 * analysis." Real git, SQLite store, local preview host, and servers on loopback.
 */

const COMMENT = "Orders need a delivery date";
const WORDS = ["one", "two", "three", "four"];

function get(port: number): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () =>
        resolvePromise({ status: res.statusCode ?? 0, body: body.replace(/\r\n/g, "\n") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

function canListen(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => resolvePromise(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolvePromise(true)));
  });
}

/**
 * A range of 21 free ports in a band of its own (28000 to 31999), so the preview
 * tests of other files, which run at the same time, never pick a port of this test. A port the
 * OS hands out is not used: Windows hands them out in sequence, so ranges built from them
 * overlap.
 */
async function freeRange(): Promise<[number, number]> {
  for (let i = 0; i < 50; i++) {
    const from = 28000 + 25 * Math.floor(Math.random() * 159);
    let free = true;
    for (let port = from; free && port <= from + 20; port++) free = await canListen(port);
    if (free) return [from, from + 20];
  }
  throw new Error("no free port range in 28000-31999");
}

function localDate(iso: string): string {
  const d = new Date(iso);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

describe("O1: the Done criterion of milestone 6", { timeout: 300_000 }, () => {
  let h: Harness | undefined;
  let sup: PreviewSupervisor | undefined;
  afterEach(async () => {
    await sup?.shutdown();
    await h?.dispose();
    h = undefined;
    sup = undefined;
  });

  it("three increments give three usable URLs and a comment on P2 reaches the analysis", async () => {
    const range = await freeRange();
    const builders = WORDS.map((word, i) =>
      buildStep({ ...passingFiles(i + 1), "content.txt": `${word}\n` }),
    );
    h = await makeHarness({
      handlers: {
        ...simpleHandlers(builders),
        "supervisor:plan": (_req, callIndex) => ({
          structuredOutput: callIndex === 0 ? spec(3) : spec(4),
        }),
      },
      repoFiles: {
        "package.json": PREVIEW_PACKAGE_JSON,
        "server.js": SERVER_JS,
        "seed.js": SEED_JS,
        "content.txt": "base\n",
        ".gitignore": "env.json\nserver.pid\ndata.json\nseed-count.txt\nnode_modules/\n",
      },
    });
    const harness = h;
    const tenantId = harness.env.tenantId;
    const store = harness.previews as NonNullable<Harness["previews"]>;
    sup = new PreviewSupervisor({
      tenantId,
      previews: store,
      host: new LocalPreviewHost({
        projectHost: harness.host,
        tempDir: join(harness.home, "tmp"),
        pollMs: 100,
      }),
      projectHost: harness.host,
      projects: harness.projects,
      store: harness.store,
      runLog: harness.runLog,
      notifier: harness.notifier,
      clock: { now: () => new Date() },
      settings: { ...previewSettings(), portRange: range, readyTimeoutMs: 30_000 },
      runnerId: "r1",
      hostName: "pc",
      secrets: [],
      prefix: "apptoria",
      liveness: (now) => localLiveness(now),
    });
    const supervisor = sup;
    const rows = async () => store.list(tenantId, { taskId: id });
    const row = async (previewId: string) =>
      (await rows()).find((r) => r.previewId === previewId) as PreviewRow;
    /** Ticks until every named preview runs (one start per tick). */
    const tickUntilRunning = async (...ids: string[]) => {
      for (let i = 0; i < 20; i++) {
        const all = await rows();
        if (ids.every((p) => all.find((r) => r.previewId === p)?.status === "running")) return;
        await supervisor.tick();
        await supervisor.idle();
      }
      throw new Error(`not running: ${JSON.stringify(await rows())}`);
    };
    const runState = async () => RunStateSchema.parse(await readJson(harness, id, "run.json"));

    // 1. Create the task and approve the plan (new_project needs it).
    const { task } = await harness.orchestrator.createTask({
      text: "An order list in three steps",
      project: harness.project,
      kind: "new_project",
      // Milestone 8 item 35: the default is auto now; this scenario is the per_milestone one.
      previews: { mode: "per_milestone" },
    });
    const id = task.id;
    expect(task.previews).toEqual({ mode: "per_milestone" });
    expect((await harness.orchestrator.run(tenantId, id)).state).toBe("plan_review");
    await harness.orchestrator.decidePlan(tenantId, id, {
      decision: "approved",
      decidedBy: "operator",
      role: "operator",
    });
    const atThird = async (r: TaskRecord) =>
      r.state === "building" && (await runState()).incrementIndex === 2;
    const stopped = await harness.orchestrator.run(tenantId, id, {
      shouldContinue: async (r) => !(await atThird(r)),
    });
    expect(stopped.state).toBe("building");

    // 2. Two previews recorded at the verified commits, with notes that pass the leak filter.
    const moves = (await harness.store.events(tenantId, id)).map((e) => `${e.from}->${e.to}`);
    expect(moves.filter((m) => m === "verifying->previewing")).toHaveLength(2);
    expect(moves.filter((m) => m === "previewing->building")).toHaveLength(2);
    for (const [previewId, unit] of [
      ["P1", "I1"],
      ["P2", "I2"],
    ] as const) {
      const r = await row(previewId);
      expect(r.status).toBe("requested");
      const report = CiReportSchema.parse(
        await readJson(harness, id, `03-verify/${unit}-a1/ci-report.json`),
      );
      expect(r.commitSha).toBe(report.headSha);
      const note =
        (await harness.runLog.readText(
          ref(harness, id),
          `previews/${previewId}/what-to-test.md`,
        )) ?? "";
      expect(() =>
        assertClientSafe(note, { extraTerms: ["claude-sonnet-5-5", "anthropic"] }),
      ).not.toThrow();
    }

    // 3. Both previews answer with their own content and the label.
    await tickUntilRunning("P1", "P2");
    for (const [previewId, word] of [
      ["P1", "one"],
      ["P2", "two"],
    ] as const) {
      const r = await row(previewId);
      const page = await get(r.port as number);
      expect(page.status).toBe(200);
      expect(page.body).toBe(
        `Preview, not the final version - ${id} ${previewId} - ${localDate(r.requestedAt)}\n${word}\n`,
      );
    }
    const ready = harness.notifier.notices.filter((n) => n.message.includes("is ready"));
    expect(ready.map((n) => n.message.split(":")[0])).toEqual([
      `Preview P1 of ${id} is ready`,
      `Preview P2 of ${id} is ready`,
    ]);
    expect(ready[0]?.message).toContain((await row("P1")).url as string);

    // 4. A comment on P2.
    expect(
      await harness.orchestrator.addPreviewFeedback(tenantId, id, {
        previewId: "P2",
        text: COMMENT,
        by: "operator",
      }),
    ).toMatchObject({ status: "recorded", ref: "P2/F1", nextIncrementId: "I3" });
    expect(await readJson(harness, id, "previews/P2/feedback.json")).toMatchObject({
      entries: [{ id: "F1", text: COMMENT }],
    });

    // 5. I3 is verified, P3 recorded, and the comment goes to the analysis.
    expect((await harness.orchestrator.run(tenantId, id)).state).toBe("plan_review");
    const events = await harness.store.events(tenantId, id);
    const toAnalysis = events.find((e) => e.from === "previewing" && e.to === "analyzing");
    expect(toAnalysis?.note).toBe("Feedback P2/F1 on a preview: keep refining");
    expect(events.filter((e) => e.from === "verifying" && e.to === "previewing")).toHaveLength(3);
    const state = await runState();
    expect(state.consumedFeedback).toEqual(["P2/F1"]);
    expect(state.feedbackResume).toEqual({ builtCount: 3 });

    // 6. "A comment on P2 reaches the analysis."
    const analyses = harness.runner.requests.filter(
      (r) => r.machine === "supervisor" && r.mode === "analyze",
    );
    expect(analyses).toHaveLength(2);
    expect(analyses[1]?.prompt).toMatch(
      new RegExp(`<feedback>[\\s\\S]*${COMMENT}[\\s\\S]*</feedback>`),
    );
    const input = (await readJson(harness, id, "00-analysis/round-2/input.json")) as {
      pendingFeedback?: string;
    };
    expect(input.pendingFeedback).toContain(COMMENT);

    // 7. The plan keeps I1 to I3, and the scope change waits for the Operator.
    const plans = harness.runner.requests.filter(
      (r) => r.machine === "supervisor" && r.mode === "plan",
    );
    expect(plans).toHaveLength(2);
    expect(plans[1]?.prompt).toContain("built_increments");
    for (const title of ["Increment 1", "Increment 2", "Increment 3"]) {
      expect(plans[1]?.prompt).toContain(title);
    }
    expect(harness.channel.plans.at(-1)?.reasons).toEqual(["feedback_changes_scope"]);
    expect(harness.runner.requests.filter((r) => r.machine === "builder")).toHaveLength(3);

    // 8. Three URLs answer at the same time with three contents.
    await tickUntilRunning("P1", "P2", "P3");
    for (const [previewId, word] of [
      ["P1", "one"],
      ["P2", "two"],
      ["P3", "three"],
    ] as const) {
      const page = await get((await row(previewId)).port as number);
      expect(page.body.endsWith(`\n${word}\n`)).toBe(true);
    }

    // 9. Approve the plan: I4 is built, P4 starts and stops P1 to make room.
    await harness.orchestrator.decidePlan(tenantId, id, {
      decision: "approved",
      decidedBy: "operator",
      role: "operator",
    });
    expect((await harness.orchestrator.run(tenantId, id)).state).toBe("human_review");
    expect(harness.runner.requests.filter((r) => r.machine === "builder")).toHaveLength(4);
    const p1Port = (await row("P1")).port as number;
    await tickUntilRunning("P4");
    expect(await row("P1")).toMatchObject({ status: "stopped", reason: "evicted" });
    // P1's server is gone: its old port answers nothing, or P4, which may have taken it.
    const old = await get(p1Port).catch(() => undefined);
    expect(old === undefined || old.body.endsWith("\nfour\n")).toBe(true);
    expect((await get((await row("P4")).port as number)).body.endsWith("\nfour\n")).toBe(true);
    const p4Ready = harness.notifier.notices.find((n) =>
      n.message.startsWith(`Preview P4 of ${id} is ready`),
    );
    expect(p4Ready?.message).toContain(`P1 of ${id} was stopped to make room.`);

    // 10. Merge: every preview is removed, with no worktree and no listening port left.
    const ports = (await rows()).map((r) => r.port).filter((p): p is number => p !== undefined);
    const merged = await harness.orchestrator.approveChange(tenantId, id, {
      decidedBy: "operator",
    });
    expect(merged.status).toBe("merged");
    expect((await harness.orchestrator.run(tenantId, id)).state).toBe("done");
    expect((await rows()).every((r) => r.desired === "removed")).toBe(true);
    // Windows may hold a folder briefly after a kill: a failed removal is tried again each tick.
    for (let i = 0; i < 40 && !(await rows()).every((r) => r.status === "removed"); i++) {
      await supervisor.tick();
      await supervisor.idle();
      if (!(await rows()).every((r) => r.status === "removed")) {
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
    expect((await rows()).map((r) => r.status)).toEqual([
      "removed",
      "removed",
      "removed",
      "removed",
    ]);
    const treeDir = join(harness.env.worktreesDir, tenantId, harness.project.projectId);
    const left = existsSync(treeDir)
      ? readdirSync(treeDir).filter((name) => /-P\d+$/.test(name))
      : [];
    expect(left).toEqual([]);
    for (const port of ports) expect(await isPortFree(port)).toBe(true);
  });
});
