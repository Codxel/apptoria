import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ClaimFileSchema,
  type PreviewConfig,
  RunStateSchema,
  TurnStartSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler } from "../../adapters/src/index.js";
import { TRIPWIRE_NOTE, TurnRefusedError } from "../src/index.js";
import {
  autoMergeConfig,
  builderOutput,
  buildStep,
  commitAll,
  git,
  type Harness,
  makeHarness,
  makeProductRepo,
  passingFiles,
  readJson,
  ref,
  spec,
  writeIn,
} from "./helpers.js";
import {
  appendLine,
  claimsOf,
  create,
  drive,
  leasesOf,
  runEvents,
  stateOf,
  TASK_TEXT,
  type TaskScript,
  TURN_REPO_FILES,
  testRunner,
  transitions,
  turnEvents,
  turnHandlers,
  waitFor,
} from "./turn-helpers.js";

/** Milestone 7 WP3: file turns in the task flow (tests TO3 to TO14, TO25, TO26, TO27). */

const OPERATOR = "operator";

function commitOnMain(h: Harness, file: string, text: string, message = `chore: edit ${file}`) {
  writeIn(h.repo, file, text);
  git(h.repo, "add", "-A");
  git(h.repo, "commit", "-m", message);
}

function isAncestor(repo: string, a: string, b: string): boolean {
  try {
    git(repo, "merge-base", "--is-ancestor", a, b);
    return true;
  } catch {
    return false;
  }
}

async function runState(h: Harness, id: string) {
  return RunStateSchema.parse(await readJson(h, id, "run.json"));
}

describe("file turns (milestone 7 WP3)", { timeout: 300_000 }, () => {
  const harnesses: Harness[] = [];
  const closers: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
    for (const h of harnesses.splice(0)) await h.dispose();
  });
  async function harness(
    scripts: Record<string, TaskScript>,
    options: Partial<Parameters<typeof makeHarness>[0]> = {},
  ): Promise<Harness> {
    const h = await makeHarness({
      handlers: turnHandlers(scripts),
      repoFiles: TURN_REPO_FILES,
      claims: true,
      ...options,
    });
    harnesses.push(h);
    return h;
  }
  async function project(h: Harness, projectId: string) {
    return h.projects.upsert({
      tenantId: h.env.tenantId,
      projectId,
      location: makeProductRepo(join(h.base, projectId), TURN_REPO_FILES),
    });
  }

  it("TO3: tasks with different files both hold and build at once; another product does not wait", async () => {
    const arrived = new Set<string>();
    const together: FakeHandler = async (req, i) => {
      arrived.add(req.taskId);
      await waitFor(() => arrived.size === 2, "both builders");
      const file = req.taskId === "T-0001" ? "src/a.txt" : "src/b.txt";
      return appendLine(file, req.taskId.replace("T-", "line "))(req, i);
    };
    let liveAtOnce = 0;
    const h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: together },
      "T-0002": { files: ["src/b.txt"], builder: together },
      "T-0003": { files: ["src/a.txt"], builder: appendLine("src/a.txt", "three") },
    });
    const runner = await testRunner(h, 2);
    closers.push(() => runner.close());
    const t1 = await create(h);
    const t2 = await create(h);
    await h.store.enqueue(h.env.tenantId, t1);
    await h.store.enqueue(h.env.tenantId, t2);
    await runner.until(async () => {
      liveAtOnce = Math.max(liveAtOnce, (await h.store.liveLeases(h.env.tenantId)).length);
      return arrived.size === 2;
    }, "both builds");
    expect(liveAtOnce).toBe(2);
    // Either may reach the turn check first; both hold.
    const rows = (await claimsOf(h).list(h.env.tenantId)).map((c) => [c.taskId, c.status]);
    expect(rows.sort()).toEqual([
      [t1, "holding"],
      [t2, "holding"],
    ]);
    await runner.drain();
    for (const id of [t1, t2]) {
      expect(await transitions(h, id)).not.toContain("plan_ready->awaiting_turn");
      expect(await stateOf(h, id)).toBe("human_review");
    }

    // Another product with the same path does not wait.
    const other = await project(h, "other");
    const t3 = await create(h, other);
    expect((await drive(h, t3, "building")).state).toBe("building");
    expect((await claimsOf(h).get(ref(h, t3)))?.status).toBe("holding");
  });

  it("TO4: shared files do not count", async () => {
    const h = await harness({
      "T-0001": { files: ["package.json", "src/a.txt"], builder: appendLine("src/a.txt", "one") },
      "T-0002": { files: ["./package.json", "src/b.txt"], builder: appendLine("src/b.txt", "two") },
    });
    const t1 = await create(h);
    const t2 = await create(h);
    expect((await drive(h, t1, "building")).state).toBe("building");
    expect((await drive(h, t2, "building")).state).toBe("building");
    const claim = ClaimFileSchema.parse(await readJson(h, t1, "01-spec/claim.json"));
    expect(claim.entries.map((e) => e.path)).toEqual(["src/a.txt"]);
    expect(claim.dropped).toEqual([{ path: "package.json", reason: "shared_file" }]);
    expect(claim.sharedFiles).toContain("package-lock.json");
    expect((await claimsOf(h).get(ref(h, t2)))?.status).toBe("holding");
  });

  it("TO5: a folder and a file in it wait for each other in either order; two files in a folder do not", async () => {
    const noop = appendLine("src/x.txt", "x");
    const cases: [string, string, string, boolean][] = [
      ["folder-first", "src/api/", "src/api/orders.ts", true],
      ["file-first", "src/api/orders.ts", "src/api/", true],
      ["siblings", "src/api/a.ts", "src/api/b.ts", false],
      ["near-name", "src/api/", "src/api2/x.ts", false],
    ];
    const scripts: Record<string, TaskScript> = {};
    cases.forEach(([, first, second], i) => {
      scripts[`T-000${2 * i + 1}`] = { files: [first], builder: noop };
      scripts[`T-000${2 * i + 2}`] = { files: [second], builder: noop };
    });
    const h = await harness(scripts);
    for (const [name, , , waits] of cases) {
      const p = await project(h, name);
      const a = await create(h, p);
      const b = await create(h, p);
      expect((await drive(h, a, "building")).state).toBe("building");
      expect((await drive(h, b, "building")).state, name).toBe(
        waits ? "awaiting_turn" : "building",
      );
    }
  });

  it("TO6: the wait takes no slot; an unrelated task is claimed; no lease and no spend while waiting", async () => {
    const h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: appendLine("src/a.txt", "one") },
      "T-0002": { files: ["src/a.txt"], builder: appendLine("src/a.txt", "two") },
      "T-0003": { files: ["src/b.txt"], builder: appendLine("src/b.txt", "three") },
    });
    const runner = await testRunner(h, 1);
    closers.push(() => runner.close());
    const ids = [await create(h), await create(h), await create(h)];
    for (const id of ids) await h.store.enqueue(h.env.tenantId, id);
    await runner.drain();
    const [t1, t2, t3] = ids as [string, string, string];
    expect(await stateOf(h, t1)).toBe("human_review");
    expect(await stateOf(h, t2)).toBe("awaiting_turn");
    expect(await stateOf(h, t3)).toBe("human_review");
    expect(await h.store.activeCount(h.env.tenantId)).toBe(0);
    const waitAt = (await h.store.events(h.env.tenantId, t2)).find((e) => e.to === "awaiting_turn")
      ?.at as string;
    // The lease of the run that parked T2 ended; none was taken after it.
    expect(leasesOf(h, t2).filter((l) => l.claimedAt > waitAt || l.releasedAt === null)).toEqual(
      [],
    );
    const after = (await runEvents(h, t2)).filter((e) => e.at > waitAt);
    expect(after.filter((e) => e.type === "step_started")).toEqual([]);
    const waits = h.notifier.notices.filter(
      (n) => n.taskId === t2 && n.message.startsWith("Waits for its turn"),
    );
    expect(waits.map((n) => n.message)).toEqual([
      `Waits for its turn behind ${t1} (human_review): src/a.txt. It uses no slot and spends nothing. Line: apptoria turn ${t2}. Skip: apptoria turn ${t2} --skip`,
    ]);
  });

  it("TO7: the line: T3 waits behind the waiting T2 although its file is free, and starts after T2 merges", async () => {
    const h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: appendLine("src/a.txt", "one") },
      "T-0002": {
        files: ["src/a.txt", "src/b.txt"],
        builder: appendLine("src/a.txt", "two", { "src/b.txt": "b two\n" }),
      },
      "T-0003": { files: ["src/b.txt"], builder: appendLine("src/b.txt", "three") },
    });
    const [t1, t2, t3] = [await create(h), await create(h), await create(h)];
    expect((await drive(h, t1)).state).toBe("human_review");
    expect((await drive(h, t2)).state).toBe("awaiting_turn");
    expect((await drive(h, t3)).state).toBe("awaiting_turn");
    expect(await claimsOf(h).blockers(ref(h, t3))).toEqual([
      { taskId: t2, seq: 2, status: "waiting", paths: ["src/b.txt"] },
    ]);
    expect((await h.store.get(h.env.tenantId, t3))?.note).toBe(
      `Waits for its turn behind ${t2}: src/b.txt`,
    );

    await h.orchestrator.approveChange(h.env.tenantId, t1, { decidedBy: OPERATOR });
    expect((await drive(h, t1)).state).toBe("done");
    expect(await stateOf(h, t2)).toBe("building");
    expect(await stateOf(h, t3)).toBe("awaiting_turn");
    expect((await h.store.get(h.env.tenantId, t2))?.note).toBe(`Its turn came: ${t1} merged`);

    expect((await drive(h, t2)).state).toBe("human_review");
    await h.orchestrator.approveChange(h.env.tenantId, t2, { decidedBy: OPERATOR });
    expect((await drive(h, t2)).state).toBe("done");
    expect(await stateOf(h, t3)).toBe("building");
    expect((await drive(h, t3)).state).toBe("human_review");
    await h.orchestrator.approveChange(h.env.tenantId, t3, { decidedBy: OPERATOR });
    expect((await drive(h, t3)).state).toBe("done");
    expect(git(h.repo, "show", "main:src/b.txt").replace(/\r\n/g, "\n")).toBe("b two\nthree");
    expect(await claimsOf(h).list(h.env.tenantId)).toEqual([]);
  });

  it("TO8: a cancel of a waiting task moves the next one up; a cancel of the holder starts it", async () => {
    const noop = appendLine("src/a.txt", "x");
    const h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: noop },
      "T-0002": { files: ["src/a.txt"], builder: noop },
      "T-0003": { files: ["src/a.txt"], builder: noop },
    });
    const [t1, t2, t3] = [await create(h), await create(h), await create(h)];
    expect((await drive(h, t1, "building")).state).toBe("building");
    expect((await drive(h, t2)).state).toBe("awaiting_turn");
    expect((await drive(h, t3)).state).toBe("awaiting_turn");
    expect((await claimsOf(h).blockers(ref(h, t3))).map((b) => b.taskId)).toEqual([t1, t2]);

    expect(await h.orchestrator.cancel(h.env.tenantId, t2, OPERATOR)).toEqual({ started: [] });
    expect((await claimsOf(h).get(ref(h, t2)))?.releaseReason).toBe("cancelled");
    expect((await claimsOf(h).blockers(ref(h, t3))).map((b) => b.taskId)).toEqual([t1]);
    expect(await stateOf(h, t3)).toBe("awaiting_turn");

    expect(await h.orchestrator.cancel(h.env.tenantId, t1, OPERATOR)).toEqual({ started: [t3] });
    expect(await stateOf(h, t3)).toBe("building");
    expect((await h.store.get(h.env.tenantId, t3))?.note).toBe(
      `Its turn came: ${t1} was cancelled`,
    );
    expect(h.notifier.notices.at(-1)?.message).toMatch(
      new RegExp(
        `^Its turn came: ${t1} was cancelled\\. It starts from the default branch at [0-9a-f]{7}\\. Continue: apptoria resume ${t3}$`,
      ),
    );
  });

  it("TO9: skipTurn starts the waiting task, records who, and keeps its entries; a task that does not wait is refused", async () => {
    const noop = appendLine("src/a.txt", "x");
    const h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: noop },
      "T-0002": { files: ["src/a.txt", "src/b.txt"], builder: noop },
      "T-0003": { files: ["src/b.txt"], builder: noop },
    });
    const [t1, t2, t3] = [await create(h), await create(h), await create(h)];
    expect((await drive(h, t1, "building")).state).toBe("building");
    expect((await drive(h, t2)).state).toBe("awaiting_turn");

    const result = await h.orchestrator.skipTurn(h.env.tenantId, t2, "ana");
    expect(result).toEqual({ taskId: t2, skippedBy: "ana", behind: [t1], paths: ["src/a.txt"] });
    expect(await stateOf(h, t2)).toBe("building");
    expect((await h.store.get(h.env.tenantId, t2))?.note).toBe(
      `Turn skipped by ana; was behind ${t1} (src/a.txt)`,
    );
    const claim = await claimsOf(h).get(ref(h, t2));
    expect(claim).toMatchObject({ status: "holding", skippedBy: "ana" });
    expect(claim?.entries.map((e) => e.path)).toEqual(["src/a.txt", "src/b.txt"]);
    expect((await turnEvents(h, t2)).at(-1)?.data).toMatchObject({
      status: "skipped",
      skippedBy: "ana",
      behind: [t1],
    });
    // Tasks behind it on its files now wait for it too.
    expect((await drive(h, t3)).state).toBe("awaiting_turn");
    expect((await claimsOf(h).blockers(ref(h, t3))).map((b) => b.taskId)).toEqual([t2]);

    await expect(h.orchestrator.skipTurn(h.env.tenantId, t1, "ana")).rejects.toThrow(
      new TurnRefusedError(`${t1} does not wait for a turn (state building).`, "not_waiting"),
    );
    // The skipped task builds from the current default branch and records the skip.
    expect((await drive(h, t2)).state).toBe("human_review");
    expect(TurnStartSchema.parse(await readJson(h, t2, "01-spec/turn.json"))).toMatchObject({
      waited: true,
      skippedBy: "ana",
      behind: [t1],
      refreshed: false,
    });
  });

  it("TO10: build start refreshes a waiting task's branch and gives the builder the note; others get none", async () => {
    let t2Head = "";
    let t2Main = "";
    const t2Builder: FakeHandler = async (req, i) => {
      t2Head = git(req.cwd, "rev-parse", "HEAD");
      t2Main = git(req.cwd, "rev-parse", "main");
      return appendLine("docs/guide.md", "two")(req, i);
    };
    let moved = "";
    const t3Builder: FakeHandler = async (req, i) => {
      if (i === 0) {
        const out = await appendLine("src/b.txt", "three")(req, i);
        commitOnMain(h, "README.md", "# Moved\n", "chore: move main between increments");
        moved = git(h.repo, "rev-parse", "main");
        return out;
      }
      return appendLine("src/b.txt", "three again")(req, i);
    };
    const h = await harness(
      {
        "T-0001": { files: ["docs/guide.md"], builder: appendLine("docs/guide.md", "one") },
        "T-0002": { files: ["docs/guide.md"], builder: t2Builder },
        "T-0003": {
          files: ["src/b.txt"],
          builder: t3Builder,
          plans: [() => spec(2, { affectedFiles: ["src/b.txt"] })],
        },
        // The merge-time sync of T3 would move its base at risk; this test is about build start.
      },
      { envVars: { APPTORIA_SYNC: "off" } },
    );
    const [t1, t2, t3] = [await create(h), await create(h), await create(h)];
    expect((await drive(h, t1)).state).toBe("human_review");
    const planBase = (await runState(h, t1)).workspace?.baseSha as string;
    expect(TurnStartSchema.parse(await readJson(h, t1, "01-spec/turn.json"))).toMatchObject({
      waited: false,
      behind: [],
      refreshed: false,
      changed: [],
      note: { written: false },
    });
    const t1Builds = h.runner.requests.filter((r) => r.machine === "builder");
    expect(t1Builds[0]?.prompt).not.toContain("changed_since_plan");

    expect((await drive(h, t2)).state).toBe("awaiting_turn");
    await h.orchestrator.approveChange(h.env.tenantId, t1, { decidedBy: OPERATOR });
    expect((await drive(h, t1)).state).toBe("done");
    const tip = git(h.repo, "rev-parse", "main");
    expect((await drive(h, t2)).state).toBe("human_review");
    expect(t2Head).toBe(tip);
    expect(t2Main).toBe(tip);
    expect((await runState(h, t2)).workspace?.baseSha).toBe(tip);
    const turn = TurnStartSchema.parse(await readJson(h, t2, "01-spec/turn.json"));
    expect(turn).toMatchObject({
      waited: true,
      behind: [t1],
      planBaseSha: planBase,
      startBaseSha: tip,
      refreshed: true,
      mergedTasks: [t1],
      changed: [{ path: "docs/guide.md", status: "modified", additions: 1, deletions: 0 }],
      invalid: [],
      note: { written: true, truncated: false },
    });
    const note = (await h.runLog.readText(ref(h, t2), "01-spec/turn-note.md")) ?? "";
    expect(note).toContain(`- docs/guide.md: modified by ${t1} (${TASK_TEXT}), +1 -0`);
    const t2Build = h.runner.requests.filter((r) => r.machine === "builder" && r.taskId === t2);
    expect(t2Build[0]?.prompt).toContain("<changed_since_plan>");
    expect(t2Build[0]?.prompt).toContain("+one");

    // A task with commits of its own is never moved.
    expect((await drive(h, t3)).state).toBe("human_review");
    const t3State = await runState(h, t3);
    expect(t3State.workspace?.baseSha).toBe(tip);
    const head = git(h.repo, "rev-parse", t3State.workspace?.branch as string);
    expect(isAncestor(h.repo, moved, head)).toBe(false);
  });

  it("TO11: an invalid plan is planned again once and builds without waiting again", async () => {
    const remove: FakeHandler = async (req) => {
      git(req.cwd, "rm", "-q", "src/a.txt");
      commitAll(req, `feat(${req.taskId}): remove a`);
      return { structuredOutput: builderOutput };
    };
    const h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: remove },
      "T-0002": {
        files: ["src/a.txt"],
        builder: appendLine("src/c.txt", "c"),
        plans: [
          () => spec(1, { affectedFiles: ["src/a.txt"] }),
          () => spec(1, { affectedFiles: ["src/c.txt"] }),
        ],
      },
    });
    const [t1, t2] = [await create(h), await create(h)];
    expect((await drive(h, t1)).state).toBe("human_review");
    expect((await drive(h, t2)).state).toBe("awaiting_turn");
    await h.orchestrator.approveChange(h.env.tenantId, t1, { decidedBy: OPERATOR });
    expect((await drive(h, t1)).state).toBe("done");
    expect((await drive(h, t2)).state).toBe("human_review");

    const moves = await transitions(h, t2);
    expect(moves.filter((m) => m === "building->analyzing")).toHaveLength(1);
    expect(moves.filter((m) => m.endsWith("->awaiting_turn"))).toHaveLength(1);
    expect(moves).not.toContain("plan_ready->plan_review");
    const back = (await h.store.events(h.env.tenantId, t2)).find(
      (e) => e.from === "building" && e.to === "analyzing",
    );
    expect(back?.note).toBe(
      `The plan no longer fits the default branch: src/a.txt was deleted or renamed by ${t1}. Planning again`,
    );
    const state = await runState(h, t2);
    expect(state.replanCount).toBe(1);
    expect(state.planVersion).toBe(2);
    const input = (await readJson(h, t2, "00-analysis/round-2/input.json")) as {
      pendingFeedback?: string;
    };
    expect(input.pendingFeedback).toContain("parts of the plan no longer hold");
    expect(input.pendingFeedback).toContain(`- src/a.txt was deleted or renamed by ${t1}`);
    expect(
      h.runner.requests.filter(
        (r) => r.machine === "supervisor" && r.mode === "plan" && r.taskId === t2,
      ),
    ).toHaveLength(2);
    expect(await readJson(h, t2, "01-spec/spec.v1.json")).toMatchObject({
      affectedFiles: ["src/a.txt"],
    });
    expect((await claimsOf(h).get(ref(h, t2)))?.entries.map((e) => e.path)).toEqual(["src/c.txt"]);
    expect(h.notifier.notices.map((n) => n.message)).toContain(
      `The plan no longer fits the default branch (src/a.txt was deleted or renamed by ${t1}). Planning again; you are asked only if the scope changes.`,
    );
  });

  it("TO11: a second invalidity blocks", async () => {
    const remove =
      (file: string): FakeHandler =>
      async (req) => {
        git(req.cwd, "rm", "-q", file);
        commitAll(req, `feat(${req.taskId}): remove ${file}`);
        return { structuredOutput: builderOutput };
      };
    let h: Harness | undefined;
    h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: remove("src/a.txt") },
      "T-0002": {
        files: ["src/a.txt"],
        builder: appendLine("src/c.txt", "c"),
        plans: [
          () => spec(1, { affectedFiles: ["src/a.txt"] }),
          () => {
            // Another change removes the file of the new plan before its build starts.
            const repo = (h as Harness).repo;
            git(repo, "rm", "-q", "src/b.txt");
            git(repo, "commit", "-q", "-m", "chore: remove b");
            return spec(1, { affectedFiles: ["src/b.txt"] });
          },
        ],
      },
    });
    const [t1, t2] = [await create(h), await create(h)];
    expect((await drive(h, t1)).state).toBe("human_review");
    expect((await drive(h, t2)).state).toBe("awaiting_turn");
    await h.orchestrator.approveChange(h.env.tenantId, t1, { decidedBy: OPERATOR });
    expect((await drive(h, t1)).state).toBe("done");
    const record = await drive(h, t2);
    expect(record.state).toBe("blocked");
    expect(record.note).toBe(
      "The plan no longer fits the default branch: src/b.txt was deleted or renamed on the default branch. Resume with instructions or cancel",
    );
    expect((await transitions(h, t2)).filter((m) => m === "building->analyzing")).toHaveLength(1);
    expect((await runState(h, t2)).replanCount).toBe(1);
  });

  it("TO12: preview feedback that adds a file another task holds: no wait, one warning, an overlap event", async () => {
    const PER_MILESTONE: PreviewConfig = { mode: "per_milestone" };
    const holder: { h?: Harness } = {};
    const withFeedback: FakeHandler = async (req, i) => {
      if (i === 1) {
        const hh = holder.h as Harness;
        await hh.orchestrator.addPreviewFeedback(hh.env.tenantId, req.taskId, {
          previewId: "P1",
          text: "Also show it on the a page",
          by: OPERATOR,
        });
      }
      return buildStep(passingFiles(i + 1))(req, i);
    };
    const h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: appendLine("src/a.txt", "one") },
      "T-0002": {
        files: ["src/b.txt"],
        builder: withFeedback,
        plans: [
          () => spec(3, { affectedFiles: ["src/b.txt"] }),
          () => spec(3, { affectedFiles: ["src/b.txt", "src/a.txt"] }),
        ],
      },
    });
    holder.h = h;
    const t1 = await create(h);
    expect((await drive(h, t1, "building")).state).toBe("building");
    const { task } = await h.orchestrator.createTask({
      text: TASK_TEXT,
      project: h.project,
      previews: PER_MILESTONE,
    });
    const t2 = task.id;
    expect((await drive(h, t2)).state).toBe("human_review");
    const moves = await transitions(h, t2);
    expect(moves).toContain("previewing->analyzing");
    expect(moves.filter((m) => m.endsWith("->awaiting_turn"))).toEqual([]);
    const overlap = (await turnEvents(h, t2)).filter((e) => e.data?.status === "overlap");
    expect(overlap).toHaveLength(1);
    expect(overlap[0]?.data).toMatchObject({ with: [t1], paths: ["src/a.txt"] });
    const warns = h.notifier.notices.filter((n) => n.taskId === t2 && n.level === "warn");
    expect(warns.map((n) => n.message)).toEqual([
      `New expected files overlap ${t1}: src/a.txt. Both go on; the second to merge is synced.`,
    ]);
    expect((await claimsOf(h).get(ref(h, t2)))?.entries.map((e) => e.path)).toContain("src/a.txt");
  });

  it("TO13: skipTurn is referenced only by the turn command; mergeDefaultInto only by the sync and the build start", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (path.endsWith(".ts")) files.push(path);
      }
    };
    for (const pkg of [
      "core",
      "machines",
      "hooks",
      "adapters",
      "orchestrator",
      "cli",
      "brain-mcp",
    ]) {
      walk(join(root, pkg, "src"));
    }
    const rel = (p: string) => p.replaceAll("\\", "/").replace(/^.*packages\//, "");
    const using = (pattern: RegExp) =>
      files
        .filter((p) => pattern.test(readFileSync(p, "utf8")))
        .map(rel)
        .sort();
    // The Orchestrator API itself, and the CLI command of milestone 7 WP6 once it exists.
    expect(using(/\bskipTurn\b/).filter((p) => p !== "cli/src/turn-command.ts")).toEqual([
      "orchestrator/src/orchestrator.ts",
    ]);
    // The port and its adapter, the sync (WP4), and the build start.
    expect(
      using(/\bmergeDefaultInto\b/).filter(
        (p) =>
          !p.startsWith("orchestrator/src/sync/") &&
          p !== "core/src/ports.ts" &&
          p !== "adapters/src/git/local-git-project-host.ts",
      ),
    ).toEqual(["orchestrator/src/turns/start.ts"]);
  });

  it("TO14: another task's merge during a build does not trip the tripwire; a builder that moves the branch still does", async () => {
    const holder: { h?: Harness } = {};
    const mergesOther: FakeHandler = async (req, i) => {
      const hh = holder.h as Harness;
      const t2 = await create(hh);
      expect((await drive(hh, t2)).state).toBe("done");
      return appendLine("src/a.txt", "one")(req, i);
    };
    const builderMoves: FakeHandler = async (req, i) => {
      const out = await appendLine("src/b.txt", "three")(req, i);
      // With the builder's identity, as a builder that got around the guard would.
      const env = { ...process.env, ...req.env };
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["commit", "--allow-empty", "-m", "sneaky"], {
        cwd: (holder.h as Harness).repo,
        env,
      });
      return out;
    };
    const h = await harness(
      {
        "T-0001": { files: ["src/a.txt"], builder: mergesOther },
        "T-0002": { files: ["docs/guide.md"], builder: appendLine("docs/guide.md", "two") },
        "T-0003": { files: ["src/b.txt"], builder: builderMoves },
      },
      { config: autoMergeConfig() },
    );
    holder.h = h;
    const t1 = await create(h);
    const record = await drive(h, t1);
    expect(record.state).not.toBe("blocked");
    const notices = (await runEvents(h, t1)).filter(
      (e) => e.type === "notice" && e.note?.startsWith("The default branch moved during the build"),
    );
    expect(notices.map((e) => e.note)).toEqual([
      "The default branch moved during the build (T-0002 merged)",
    ]);
    expect((await runEvents(h, t1)).filter((e) => e.type === "hook_denied")).toEqual([]);

    const t3 = await create(h);
    const blocked = await drive(h, t3);
    expect(blocked.state).toBe("blocked");
    expect(blocked.note).toBe(TRIPWIRE_NOTE);
  });

  it("TO25: a crash after the turn check and before the move: the rerun repeats it from the row", async () => {
    const noop = appendLine("src/a.txt", "x");
    const h = await harness({
      "T-0001": { files: ["src/a.txt"], builder: noop },
      "T-0002": { files: ["src/a.txt"], builder: noop },
      "T-0003": { files: ["src/a.txt"], builder: noop },
    });
    // Throws right after the first `turn` event, as a process killed there.
    const crashing = h.reopen({
      wrapRunLog: (inner) => ({
        ...inner,
        appendLine: async (r, p, line) => {
          await inner.appendLine(r, p, line);
          if (p === "events.jsonl" && line.includes('"type":"turn"')) throw new Error("killed");
        },
        writeJson: (...a) => inner.writeJson(...a),
        writeText: (...a) => inner.writeText(...a),
        writeBytes: (...a) => inner.writeBytes(...a),
        readJson: (...a) => inner.readJson(...a),
        readText: (...a) => inner.readText(...a),
        list: (...a) => inner.list(...a),
        localDir: (...a) => inner.localDir(...a),
        acquireLock: (...a) => inner.acquireLock(...a),
      }),
    });
    closers.push(() => crashing.close());
    const [t1, t2, t3] = [await create(h), await create(h), await create(h)];
    // A holding row and a task still in plan_ready: the rerun builds.
    await expect(drive(crashing, t1, "building")).rejects.toThrow("killed");
    expect(await stateOf(h, t1)).toBe("plan_ready");
    expect((await claimsOf(h).get(ref(h, t1)))?.status).toBe("holding");
    expect((await drive(h, t1, "building")).state).toBe("building");
    expect((await claimsOf(h).get(ref(h, t1)))?.seq).toBe(1);

    // A waiting row: the rerun computes it again and waits.
    await expect(drive(crashing, t2)).rejects.toThrow("killed");
    expect(await stateOf(h, t2)).toBe("plan_ready");
    expect((await drive(h, t2)).state).toBe("awaiting_turn");

    // A waiting row whose blocker went away in between: the rerun does not wait.
    await expect(drive(crashing, t3)).rejects.toThrow("killed");
    expect((await claimsOf(h).get(ref(h, t3)))?.status).toBe("waiting");
    await claimsOf(h).release(ref(h, t1), "cancelled");
    await claimsOf(h).release(ref(h, t2), "cancelled");
    expect((await drive(h, t3, "building")).state).toBe("building");
    expect(await claimsOf(h).get(ref(h, t3))).toMatchObject({ status: "holding", seq: 3 });
  });

  it("TO26: the turn keeper repairs, promotes, moves waiting tasks on when turns are off, and sends the stale notice once a day", async () => {
    let clock = Date.now();
    const noop = appendLine("src/a.txt", "x");
    const scripts: Record<string, TaskScript> = {};
    for (let i = 1; i <= 9; i++) scripts[`T-000${i}`] = { files: ["src/a.txt"], builder: noop };
    const h = await harness(scripts, { now: () => new Date(clock) });
    const claims = claimsOf(h);
    const tick = () => h.orchestrator.tickTurns(h.env.tenantId);

    // An open row of a finished task (a crash between the merge and the release).
    const t1 = await create(h);
    expect((await drive(h, t1, "building")).state).toBe("building");
    await h.orchestrator.cancel(h.env.tenantId, t1, OPERATOR);
    await claims.enter({ ref: ref(h, t1), projectId: "demo", planVersion: 1, entries: [] });
    expect((await claims.get(ref(h, t1)))?.status).toBe("holding");
    await tick();
    expect((await claims.get(ref(h, t1)))?.status).toBe("released");

    // Promotion that a crash left undone, and a half-done move.
    const t2 = await create(h);
    const t3 = await create(h);
    const t4 = await create(h);
    expect((await drive(h, t2, "building")).state).toBe("building");
    expect((await drive(h, t3)).state).toBe("awaiting_turn");
    expect((await drive(h, t4)).state).toBe("awaiting_turn");
    await claims.release(ref(h, t2), "cancelled");
    await tick();
    expect(await stateOf(h, t3)).toBe("building");
    expect((await h.store.get(h.env.tenantId, t3))?.note).toBe(
      `Its turn came: ${t2} was cancelled`,
    );
    expect(await stateOf(h, t4)).toBe("awaiting_turn");
    await claims.release(ref(h, t3), "cancelled");
    await claims.promote({ tenantId: h.env.tenantId, projectId: "demo" });
    expect((await claims.get(ref(h, t4)))?.status).toBe("holding");
    expect(await stateOf(h, t4)).toBe("awaiting_turn");
    await tick();
    expect(await stateOf(h, t4)).toBe("building");
    expect((await h.store.get(h.env.tenantId, t4))?.note).toBe(
      `Its turn came: ${t3} was cancelled`,
    );

    // The stale notice: only behind a task that waits for the Operator, once per day.
    const t5 = await create(h);
    expect((await drive(h, t5)).state).toBe("awaiting_turn");
    clock += 25 * 3_600_000;
    await tick();
    expect(h.notifier.notices.filter((n) => n.level === "warn")).toEqual([]);
    await h.orchestrator.blockByFactory(h.env.tenantId, t4, "Stopped for the test");
    await tick();
    await tick();
    const stale = () => h.notifier.notices.filter((n) => n.taskId === t5 && n.level === "warn");
    expect(stale().map((n) => n.message)).toEqual([
      `${t5} has waited 25 h behind ${t4}, which waits for you (blocked). Decide: apptoria status ${t4}. Or skip the turn: apptoria turn ${t5} --skip`,
    ]);
    clock += 25 * 3_600_000;
    await tick();
    expect(stale()).toHaveLength(2);

    // Turns switched off for the product while a task waits: the keeper moves it on.
    commitOnMain(
      h,
      "brain/factory.json",
      `${JSON.stringify({ stack: "web", files: { turns: false } })}\n`,
    );
    await tick();
    expect(await stateOf(h, t5)).toBe("building");
    expect((await h.store.get(h.env.tenantId, t5))?.note).toBe("Turns are off; building");
  });

  it("TO26: the runner loop calls the turn tick every tick, and a throwing tick does not stop it", async () => {
    const h = await harness({});
    let calls = 0;
    const runner = await testRunner(h, 1, {
      turns: {
        tick: async () => {
          calls += 1;
          throw new Error("broken tick");
        },
      },
    });
    closers.push(() => runner.close());
    await runner.until(() => calls >= 3, "three ticks");
    await runner.drain();
    expect(calls).toBeGreaterThanOrEqual(4);
    expect(runner.logs.filter((l) => l === "Turn tick failed: broken tick").length).toBe(calls);
  });

  it("TO27: a file the plan did not list joins the claim after the unit is verified, and a later task waits for it", async () => {
    const h = await harness({
      "T-0001": {
        files: ["src/a.txt"],
        builder: appendLine("src/a.txt", "one", { "src/extra.txt": "extra\n" }),
      },
      "T-0002": { files: ["src/extra.txt"], builder: appendLine("src/extra.txt", "two") },
    });
    const [t1, t2] = [await create(h), await create(h)];
    expect((await drive(h, t1)).state).toBe("human_review");
    const entries = (await claimsOf(h).get(ref(h, t1)))?.entries ?? [];
    expect(entries.map((e) => [e.path, e.source])).toEqual([
      ["src/a.txt", "plan"],
      ["src/extra.txt", "built"],
    ]);
    expect((await drive(h, t2)).state).toBe("awaiting_turn");
    expect((await claimsOf(h).blockers(ref(h, t2)))[0]).toMatchObject({
      taskId: t1,
      paths: ["src/extra.txt"],
    });
  });
});
