import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Liveness,
  type PreviewRow,
  PreviewSchema,
  type PreviewSettings,
  previewSettings,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { PreviewSupervisor, runLoop } from "../src/index.js";
import {
  git,
  type Harness,
  makeHarness,
  RecordingNotifier,
  readJson,
  ref,
  simpleHandlers,
} from "./helpers.js";
import {
  commitOnBranch,
  FakePreviewHost,
  PREVIEW_PACKAGE_JSON,
  seedPreview,
} from "./preview-helpers.js";
import { FakeClock, makeRunnerHarness } from "./runner-helpers.js";

/** Milestone 6 WP6: the preview supervisor (tests S1 to S10) and the import boundary (O13). */

const SECRET = "sk-test-secret-value-1234567890";

type World = {
  h: Harness;
  host: FakePreviewHost;
  clock: FakeClock;
  notifier: RecordingNotifier;
  sup: PreviewSupervisor;
  baseSha: string;
  sha: string;
  /** pids the fake machine reports alive. */
  alive: Set<number>;
  bootAt: number;
  supervisor(options?: {
    runnerId?: string;
    settings?: Partial<PreviewSettings>;
  }): PreviewSupervisor;
  task(): Promise<string>;
  seed(taskId: string, extra?: Partial<Parameters<typeof seedPreview>[1]>): Promise<PreviewRow>;
  row(taskId: string, previewId: string): Promise<PreviewRow>;
  /** One tick and the start it began. */
  step(sup?: PreviewSupervisor): Promise<void>;
};

describe("preview supervisor (milestone 6 WP6)", { timeout: 120_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });

  async function world(
    options: { settings?: Partial<PreviewSettings>; repoFiles?: Record<string, string> } = {},
  ): Promise<World> {
    const h = await makeHarness({
      handlers: simpleHandlers([]),
      repoFiles: { "package.json": PREVIEW_PACKAGE_JSON, ...options.repoFiles },
    });
    harnesses.push(h);
    const host = new FakePreviewHost(h.host);
    const clock = new FakeClock();
    const notifier = new RecordingNotifier();
    const baseSha = git(h.repo, "rev-parse", "HEAD");
    const sha = commitOnBranch(h.repo, "work", { "content.txt": "one\n" });
    const alive = new Set<number>();
    const w: World = {
      h,
      host,
      clock,
      notifier,
      baseSha,
      sha,
      alive,
      bootAt: clock.now().getTime() - 3600_000,
      sup: undefined as unknown as PreviewSupervisor,
      supervisor: (o = {}) =>
        new PreviewSupervisor({
          tenantId: h.env.tenantId,
          previews: h.previews as NonNullable<Harness["previews"]>,
          host,
          projectHost: h.host,
          projects: h.projects,
          store: h.store,
          runLog: h.runLog,
          notifier,
          clock,
          settings: { ...previewSettings(), ...options.settings, ...o.settings },
          runnerId: o.runnerId ?? "r1",
          hostName: "pc",
          secrets: [SECRET],
          prefix: "apptoria",
          liveness: (now): Liveness => ({
            host: "pc",
            now,
            isAlive: (pid) => alive.has(pid),
            beforeBoot: (at) => Date.parse(at) < w.bootAt,
          }),
        }),
      task: async () =>
        (await h.orchestrator.createTask({ text: "A task", project: h.project })).task.id,
      seed: async (taskId, extra = {}) => {
        const row = await seedPreview(h, { taskId, sha, baseSha, at: clock.now(), ...extra });
        clock.advance(1000);
        return row;
      },
      row: async (taskId, previewId) => {
        const row = await h.previews?.get(ref(h, taskId), previewId);
        if (!row) throw new Error(`no row ${taskId}/${previewId}`);
        return row;
      },
      step: async (sup) => {
        const s = sup ?? w.sup;
        await s.tick();
        await s.idle();
        clock.advance(1000);
      },
    };
    w.sup = w.supervisor();
    return w;
  }

  it("S1: a requested row is prepared, checked, started, and notified once", async () => {
    const w = await world();
    const id = await w.task();
    await w.seed(id);
    await w.step();
    const row = await w.row(id, "P1");
    expect(row).toMatchObject({
      status: "running",
      desired: "running",
      runnerId: "r1",
      host: "pc",
      worktree: true,
      prepared: true,
      notified: true,
    });
    expect(row.url).toMatch(/^http:\/\/localhost:43\d\d$/);
    expect(w.host.prepares).toEqual(["P1"]);
    expect(w.host.starts).toHaveLength(1);
    const input = w.host.starts[0]?.input;
    // No dependencies: no install, as verification decides.
    expect(input?.commands).toEqual({
      seed: "npm run seed:preview",
      start: "npm run preview",
    });
    expect(input?.env).toMatchObject({
      APP_PREVIEW: "1",
      APP_PREVIEW_TASK: id,
      APP_PREVIEW_ID: "P1",
      APP_PREVIEW_LABEL: `Preview, not the final version - ${id} P1 - 2026-12-07`,
    });
    expect(input?.logFile).toBe(join(w.h.env.runsDir, id, "previews", "P1", "server.log"));
    expect(w.notifier.notices).toHaveLength(1);
    const notice = w.notifier.notices[0];
    expect(notice?.level).toBe("info");
    expect(notice?.message).toContain(
      `Preview P1 of ${id} is ready: ${row.url} (I1: Increment 1).`,
    );
    expect(notice?.message).toContain("What to test: Try the new part; Check the list.");
    expect(notice?.message).toContain(`Open it: apptoria preview ${id} --open P1.`);
    expect(notice?.message).toContain(`Comment: apptoria preview ${id} --feedback "<text>"`);

    const preview = PreviewSchema.parse(await readJson(w.h, id, "previews/P1/preview.json"));
    expect(preview).toMatchObject({ status: "running", url: row.url, runnerId: "r1" });
    expect(preview.checks.map((c) => `${c.name}:${c.status}`)).toEqual([
      "secret_files:passed",
      "secret_values:passed",
      "scrubbed_env:passed",
      "loopback:passed",
    ]);
    const history = ((await w.h.runLog.readText(ref(w.h, id), "previews/P1/history.jsonl")) ?? "")
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as { status: string });
    expect(history.map((l) => l.status)).toEqual(["starting", "running"]);

    await w.step();
    await w.step();
    expect(w.host.starts).toHaveLength(1);
    expect(w.notifier.notices).toHaveLength(1);
  });

  it("S2: one start at a time, oldest request first", async () => {
    const w = await world();
    const id = await w.task();
    await w.seed(id, { unitId: "I1" });
    await w.seed(id, { unitId: "I2" });
    let release: () => void = () => {};
    w.host.gate = new Promise((resolve) => {
      release = resolve;
    });
    await w.sup.tick();
    while (w.host.starts.length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
    // The second waits in the table while the first start is in flight.
    await w.sup.tick();
    await w.sup.tick();
    expect(w.host.starts.map((s) => s.previewId)).toEqual(["P1"]);
    expect((await w.row(id, "P2")).status).toBe("requested");
    w.host.gate = undefined;
    release();
    await w.sup.idle();
    expect((await w.row(id, "P1")).status).toBe("running");
    await w.step();
    expect(w.host.starts.map((s) => s.previewId)).toEqual(["P1", "P2"]);
    expect((await w.row(id, "P2")).status).toBe("running");
    // Two running previews never share a port.
    expect((await w.row(id, "P1")).port).not.toBe((await w.row(id, "P2")).port);
  });

  it("S3: a fourth start stops the oldest running one and the notice names it", async () => {
    const w = await world();
    const id = await w.task();
    for (const unit of ["I1", "I2", "I3", "I4"]) await w.seed(id, { unitId: unit });
    for (let i = 0; i < 4; i++) await w.step();
    const statuses = async () =>
      Promise.all(["P1", "P2", "P3", "P4"].map(async (p) => (await w.row(id, p)).status));
    expect(await statuses()).toEqual(["stopped", "running", "running", "running"]);
    const p1 = await w.row(id, "P1");
    expect(p1).toMatchObject({ reason: "evicted", desired: "stopped" });
    expect(w.host.running()).toHaveLength(3);
    const ready = w.notifier.notices.filter((n) => n.message.includes("is ready"));
    expect(ready).toHaveLength(4);
    expect(ready[3]?.message).toContain(`P1 of ${id} was stopped to make room.`);

    // Opening P1 again evicts the next oldest, P2.
    await w.h.previews?.setDesired(ref(w.h, id), "P1", "running");
    await w.step();
    expect(await statuses()).toEqual(["running", "stopped", "running", "running"]);
    expect((await w.row(id, "P2")).reason).toBe("evicted");
    // A restart sends no second ready notice.
    expect(w.notifier.notices.filter((n) => n.message.includes("is ready"))).toHaveLength(4);
  });

  it("S4: a failed start of each reason is recorded and notified once, and --open retries", async () => {
    const reasons = [
      "install_failed",
      "seed_failed",
      "no_free_port",
      "port_busy",
      "start_failed",
      "not_ready",
      "not_loopback",
    ] as const;
    const w = await world();
    const id = await w.task();
    for (const reason of reasons) {
      await w.seed(id);
      w.host.startScript.push({ reason, detail: `${reason} detail with ${SECRET}\nsecond line` });
    }
    // A commit the repository does not have, and a product with no start command.
    const missing = await w.seed(id, { sha: "0123456789abcdef0123456789abcdef01234567" });
    const noStart = commitOnBranch(w.h.repo, "no-start", {
      "package.json": `${JSON.stringify({ name: "x", scripts: { test: "node --test" } })}\n`,
    });
    const bare = await w.seed(id, { sha: noStart });
    for (let i = 0; i < reasons.length + 2; i++) await w.step();

    const rows = await w.h.previews?.list(w.h.env.tenantId, { taskId: id });
    expect(rows?.map((r) => [r.status, r.desired, r.reason])).toEqual([
      ...reasons.map((r) => ["failed", "stopped", r]),
      ["failed", "stopped", "commit_missing"],
      ["failed", "stopped", "no_start_command"],
    ]);
    expect(rows?.every((r) => r.notified && !r.failureRecorded)).toBe(true);
    expect((await w.row(id, "P1")).detail).not.toContain(SECRET);
    expect((await w.row(id, missing.previewId)).worktree).toBe(false);
    expect((await w.row(id, bare.previewId)).worktree).toBe(true);
    const warns = w.notifier.notices.filter((n) => n.level === "warn");
    expect(warns).toHaveLength(reasons.length + 2);
    expect(warns[0]?.message).toBe(
      `Preview P1 of ${id} did not start (install_failed): install_failed detail with ***. The task continues. Retry: apptoria preview ${id} --open P1`,
    );
    const preview = PreviewSchema.parse(await readJson(w.h, id, "previews/P1/preview.json"));
    expect(preview).toMatchObject({ status: "failed", reason: "install_failed" });

    // No retry on later ticks.
    const starts = w.host.starts.length;
    await w.step();
    await w.step();
    expect(w.host.starts.length).toBe(starts);

    // --open (desired running) tries again and sends no second notice.
    await w.h.previews?.setDesired(ref(w.h, id), "P1", "running");
    await w.step();
    expect((await w.row(id, "P1")).status).toBe("running");
    expect(w.host.starts.length).toBe(starts + 1);
    expect(w.notifier.notices.filter((n) => n.level === "warn")).toHaveLength(reasons.length + 2);
    expect(w.notifier.notices.filter((n) => n.message.includes("is ready"))).toHaveLength(0);
  });

  it("S5: an exit of a running preview stops it with one notice", async () => {
    const w = await world();
    const id = await w.task();
    await w.seed(id);
    await w.step();
    const row = await w.row(id, "P1");
    w.host.exit(row.pid as number, 1);
    await new Promise((resolve) => setImmediate(resolve));
    await w.step();
    const after = await w.row(id, "P1");
    expect(after).toMatchObject({ status: "stopped", desired: "stopped", reason: "exited" });
    expect(after.detail).toMatch(/^exit code 1/);
    expect(after.pid).toBeUndefined();
    const warns = w.notifier.notices.filter((n) => n.level === "warn");
    expect(warns.map((n) => n.message)).toEqual([
      `Preview P1 of ${id} stopped: the app exited (code 1). Restart: apptoria preview ${id} --open P1`,
    ]);
    await w.step();
    expect(w.notifier.notices.filter((n) => n.level === "warn")).toHaveLength(1);
    expect(w.host.starts).toHaveLength(1);
  });

  it("S6: shutdown stops everything; startup kills live leftovers and marks them stopped", async () => {
    const w = await world();
    const a = await w.task();
    const b = await w.task();
    await w.seed(a, { unitId: "I1" });
    await w.seed(a, { unitId: "I2" });
    await w.step();
    await w.step();
    await w.seed(b, { unitId: "I1", desired: "stopped" });
    await w.h.previews?.update(ref(w.h, b), "P1", { status: "requested" }, { desired: "running" });
    expect(await w.sup.shutdown()).toBe(2);
    for (const p of ["P1", "P2"]) {
      expect(await w.row(a, p)).toMatchObject({
        status: "stopped",
        desired: "stopped",
        reason: "runner_stopped",
      });
    }
    expect(w.host.running()).toEqual([]);
    expect((await w.row(b, "P1")).status).toBe("requested");

    // A runner died: rows still say running under it.
    const now = w.clock.now();
    const before = new Date(w.bootAt - 60_000).toISOString();
    await w.h.previews?.update(
      ref(w.h, a),
      "P1",
      { status: "stopped" },
      {
        status: "running",
        runnerId: "dead",
        host: "pc",
        pid: 4242,
        startedAt: now.toISOString(),
      },
    );
    await w.h.previews?.update(
      ref(w.h, a),
      "P2",
      { status: "stopped" },
      {
        status: "running",
        runnerId: "dead",
        host: "pc",
        pid: 4343,
        startedAt: before,
      },
    );
    await w.h.previews?.update(
      ref(w.h, b),
      "P1",
      { status: "requested" },
      {
        status: "starting",
        runnerId: "dead",
        host: "pc",
      },
    );
    w.alive.add(4242);
    w.alive.add(4343);
    const notices = w.notifier.notices.length;
    const next = w.supervisor({ runnerId: "r2" });
    await next.startup();
    expect(w.host.leftovers).toEqual([4242]);
    for (const [task, p] of [
      [a, "P1"],
      [a, "P2"],
      [b, "P1"],
    ] as const) {
      expect(await w.row(task, p)).toMatchObject({
        status: "stopped",
        desired: "stopped",
        reason: "runner_stopped",
      });
    }
    const fresh = w.notifier.notices.slice(notices).map((n) => n.message);
    expect(fresh).toEqual([
      `2 previews of ${a} stopped with the runner. Restart one: apptoria preview ${a} --open P2`,
      `1 preview of ${b} stopped with the runner. Restart one: apptoria preview ${b} --open P1`,
    ]);
  });

  it("S7: removal stops, removes the worktree, and retries; the hourly pass expires rows", async () => {
    const w = await world();
    const a = await w.task();
    await w.seed(a);
    await w.step();
    const running = await w.row(a, "P1");
    const folder = join(w.h.env.worktreesDir, w.h.env.tenantId, w.h.project.projectId, `${a}-P1`);
    expect(existsSync(folder)).toBe(true);
    await w.h.previews?.setDesiredForTask(ref(w.h, a), "removed", "merged");
    w.host.removeScript.push(false);
    await w.step();
    expect(w.host.stops).toContain(running.pid);
    expect(await w.row(a, "P1")).toMatchObject({ status: "stopped", worktree: true });
    await w.step();
    expect(await w.row(a, "P1")).toMatchObject({
      status: "removed",
      desired: "removed",
      reason: "merged",
      worktree: false,
    });
    expect((await w.row(a, "P1")).removedAt).toBeDefined();
    expect(existsSync(folder)).toBe(false);
    const preview = PreviewSchema.parse(await readJson(w.h, a, "previews/P1/preview.json"));
    expect(preview).toMatchObject({ status: "removed", reason: "merged" });

    // The hourly pass: a row past expires_at and a row of a done task.
    const old = await w.task();
    const done = await w.task();
    await w.seed(old, { status: "stopped", desired: "stopped" });
    await w.seed(done, { status: "stopped", desired: "stopped" });
    const record = await w.h.store.get(w.h.env.tenantId, done);
    await w.h.store.transition(
      w.h.env.tenantId,
      done,
      record?.state as Parameters<typeof w.h.store.transition>[2],
      "done",
    );
    // The pass ran at the first tick; it runs again only after an hour.
    w.clock.advance(14 * 86_400_000 + 1000);
    await w.step();
    await w.step();
    expect(await w.row(old, "P1")).toMatchObject({ status: "removed", reason: "expired" });
    expect(await w.row(done, "P1")).toMatchObject({ status: "removed", reason: "merged" });
  });

  it("S8: at the disk limit the oldest stopped worktree is deleted and prepared again on open", async () => {
    const w = await world();
    const id = await w.task();
    for (let i = 1; i <= 7; i++) await w.seed(id, { unitId: `I${i}` });
    for (let i = 0; i < 6; i++) await w.step();
    const rows = async () => (await w.h.previews?.list(w.h.env.tenantId, { taskId: id })) ?? [];
    expect((await rows()).filter((r) => r.worktree)).toHaveLength(6);
    await w.step();
    const after = await rows();
    expect(after.filter((r) => r.worktree)).toHaveLength(6);
    expect(after.find((r) => r.previewId === "P1")).toMatchObject({
      status: "stopped",
      worktree: false,
      prepared: false,
    });
    expect(w.host.removes).toEqual(["P1"]);
    expect(after.find((r) => r.previewId === "P7")?.status).toBe("running");

    await w.h.previews?.setDesired(ref(w.h, id), "P1", "running");
    await w.step();
    const reopened = w.host.starts.at(-1);
    expect(reopened?.previewId).toBe("P1");
    expect(reopened?.input.prepared).toBe(false);
    expect(w.host.prepares.filter((p) => p === "P1")).toHaveLength(2);
    expect(w.host.removes).toEqual(["P1", "P2"]);
  });

  it("S9: a tracked .env is left out; a secret value fails before any command runs", async () => {
    const w = await world();
    const id = await w.task();
    const withEnv = commitOnBranch(w.h.repo, "with-env", { ".env": "GREETING=hello\n" });
    const leaky = commitOnBranch(w.h.repo, "leaky", {
      "src/config.js": `module.exports = { key: "${SECRET}" };\n`,
    });
    await w.seed(id, { sha: withEnv });
    await w.seed(id, { sha: leaky });
    await w.step();
    await w.step();
    const folder = join(w.h.env.worktreesDir, w.h.env.tenantId, w.h.project.projectId, `${id}-P1`);
    expect(existsSync(join(folder, ".env"))).toBe(false);
    expect(existsSync(join(folder, "package.json"))).toBe(true);
    const p1 = PreviewSchema.parse(await readJson(w.h, id, "previews/P1/preview.json"));
    expect(p1.checks.find((c) => c.name === "secret_files")).toMatchObject({ status: "fixed" });
    expect(p1.checks.find((c) => c.name === "secret_files")?.detail).toContain(".env");

    const p2 = await w.row(id, "P2");
    expect(p2).toMatchObject({ status: "failed", reason: "secret_in_source" });
    expect(p2.detail).toContain("src/config.js");
    expect(p2.detail).not.toContain(SECRET);
    expect(w.host.starts.map((s) => s.previewId)).toEqual(["P1"]);
    const preview = PreviewSchema.parse(await readJson(w.h, id, "previews/P2/preview.json"));
    expect(preview.checks.find((c) => c.name === "secret_values")?.status).toBe("failed");
    expect(JSON.stringify(preview)).not.toContain(SECRET);
  });
});

describe("runner loop and previews (S10)", () => {
  it("ticks the supervisor every tick, survives a throwing tick, and shuts it down before markStopped", async () => {
    const r = await makeRunnerHarness();
    try {
      const order: string[] = [];
      let ticks = 0;
      r.deps = {
        ...r.deps,
        previews: {
          tick: async () => {
            ticks += 1;
            if (ticks === 2) throw new Error("preview store busy");
          },
          shutdown: async () => {
            order.push("previews.shutdown");
            return 2;
          },
        },
        registry: {
          heartbeat: (...args) => r.registry.heartbeat(...args),
          markStopped: async (...args) => {
            order.push("markStopped");
            return r.registry.markStopped(...args);
          },
        },
      };
      for (let i = 0; i < 3; i++) expect(await r.tick()).toEqual({ exit: false });
      expect(ticks).toBe(3);
      expect(r.logs).toContain("Preview tick failed: preview store busy");
      expect(await runLoop(r.deps, { state: r.state, once: true })).toBe("idle");
      expect(ticks).toBe(4);
      expect(order).toEqual(["previews.shutdown", "markStopped"]);
      expect(r.logs).toContain("2 previews stopped with the runner");
    } finally {
      await r.close();
    }
  });
});

describe("who starts previews (O13)", () => {
  it("PreviewHost.start is called only by preview/supervisor.ts and UrlOpener is used only by the preview command", () => {
    const packages = fileURLToPath(new URL("../../", import.meta.url));
    const sources: { rel: string; text: string }[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === "node_modules" || name === "dist" || name === "test") continue;
        const abs = join(dir, name);
        if (statSync(abs).isDirectory()) walk(abs);
        else if (name.endsWith(".ts")) {
          const rel = relative(packages, abs).split("\\").join("/");
          if (!rel.includes("/src/")) continue;
          // Code only: comments may name the port.
          const text = readFileSync(abs, "utf8")
            .split(/\r?\n/)
            .filter((line) => !/^\s*(\/\/|\/\*|\*)/.test(line))
            .join("\n");
          sources.push({ rel, text });
        }
      }
    };
    walk(packages);
    const hostAllowed = new Set([
      "core/src/ports.ts",
      "adapters/src/preview/local-preview-host.ts",
      "adapters/src/index.ts",
      "orchestrator/src/preview/supervisor.ts",
      // Builds the supervisor with the local host; never calls it.
      "cli/src/runner-command.ts",
    ]);
    const hostUsers = sources
      .filter((s) => /\b(PreviewHost|LocalPreviewHost)\b/.test(s.text))
      .map((s) => s.rel)
      .filter((rel) => !hostAllowed.has(rel));
    expect(hostUsers).toEqual([]);
    const starters = sources
      .filter((s) => /\bhost\.start\(/.test(s.text) && s.rel.startsWith("orchestrator/"))
      .map((s) => s.rel);
    expect(starters).toEqual(["orchestrator/src/preview/supervisor.ts"]);
    expect(
      sources.find((s) => s.rel === "cli/src/runner-command.ts")?.text.match(/\.start\(/g) ?? [],
    ).toEqual([]);

    const openerAllowed = new Set([
      "core/src/ports.ts",
      "adapters/src/system/open-url.ts",
      "adapters/src/index.ts",
      "cli/src/preview-command.ts",
    ]);
    const openerUsers = sources
      .filter((s) => /\b(UrlOpener|LocalUrlOpener)\b/.test(s.text))
      .map((s) => s.rel)
      .filter((rel) => !openerAllowed.has(rel));
    expect(openerUsers).toEqual([]);
  });
});
