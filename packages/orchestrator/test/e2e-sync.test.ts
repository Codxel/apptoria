import { join } from "node:path";
import {
  type FactoryConfig,
  RiskGateCheckSchema,
  RunStateSchema,
  type SyncRecord,
  SyncRecordSchema,
  VerdictSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandlers } from "../../adapters/src/index.js";
import { FsProjectLocks, LocalCommandRunner } from "../../adapters/src/index.js";
import { MERGE_BUSY_REASON } from "../src/index.js";
import {
  autoMergeConfig,
  git,
  type Harness,
  makeHarness,
  readJson,
  ref,
  reviewerReply,
  riskReply,
  writeIn,
} from "./helpers.js";
import {
  addDependency,
  appendLine,
  claimsOf,
  create,
  DEPS_REPO_FILES,
  dependencyBuilder,
  drive,
  fileAt,
  runEvents,
  stateOf,
  type TaskScript,
  TURN_REPO_FILES,
  transitions,
  turnHandlers,
} from "./turn-helpers.js";

/** Milestone 7 WP4: the merge-time sync without the builder (TO15, TO16, TO21, TO22, TO24, TO25). */

function commitOnMain(h: Harness, file: string, text: string, message = `chore: edit ${file}`) {
  writeIn(h.repo, file, text);
  git(h.repo, "add", "-A");
  git(h.repo, "commit", "-m", message);
}

async function runState(h: Harness, id: string) {
  return RunStateSchema.parse(await readJson(h, id, "run.json"));
}

async function syncRecord(h: Harness, id: string, round: number): Promise<SyncRecord> {
  return SyncRecordSchema.parse(await readJson(h, id, `06-risk/sync/round-${round}/sync.json`));
}

async function gateChecks(h: Harness, id: string) {
  const text = (await h.runLog.readText(ref(h, id), "06-risk/risk-gates.jsonl")) ?? "";
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim() !== "")
    .map((l) => RiskGateCheckSchema.parse(JSON.parse(l)));
}

function requests(h: Harness, machine: string, id = "T-0001") {
  return h.runner.requests.filter((r) => r.machine === machine && r.taskId === id);
}

/** The change of the task: one line in `src/a.txt`. */
const A_TASK: Record<string, TaskScript> = {
  "T-0001": { files: ["src/a.txt"], builder: appendLine("src/a.txt", "mine") },
  "T-0002": { files: ["src/b.txt"], builder: appendLine("src/b.txt", "second") },
};

describe("the merge-time sync (milestone 7 WP4)", { timeout: 300_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });

  /**
   * A harness whose code reviewer runs `move` once, so the default branch moves after the review
   * and before the risk step.
   */
  async function harness(
    move: (h: Harness) => void,
    options: Partial<Parameters<typeof makeHarness>[0]> & { extra?: FakeHandlers } = {},
  ): Promise<Harness> {
    let moved = false;
    const { extra, ...rest } = options;
    const h: Harness = await makeHarness({
      config: autoMergeConfig(),
      repoFiles: TURN_REPO_FILES,
      claims: true,
      handlers: {
        ...turnHandlers(A_TASK),
        codeReviewer: () => {
          if (!moved) {
            moved = true;
            move(h);
          }
          return reviewerReply();
        },
        ...extra,
      },
      ...rest,
    });
    harnesses.push(h);
    return h;
  }

  it("TO15: a default branch that moved only in brain/ is not synced; the reviewed head merges", async () => {
    const h = await harness((hh) => commitOnMain(hh, "brain/notes.md", "# Notes\n"));
    const id = await create(h);
    expect((await drive(h, id)).state).toBe("done");
    expect(await h.runLog.list(ref(h, id), "06-risk/sync/")).toEqual([]);
    const verdict = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.json"));
    const checks = await gateChecks(h, id);
    // automerge does not record the same successful check twice.
    expect(checks.map((c) => [c.headSha, c.conclusion])).toEqual([[verdict.headSha, "success"]]);
    expect(checks[0]?.sync).toBeUndefined();
    expect(
      (await runEvents(h, id)).some((e) =>
        e.note?.startsWith("The default branch moved only in brain/ (1 commit); no sync"),
      ),
    ).toBe(true);
    expect(git(h.repo, "rev-parse", "main^2")).toBe(verdict.headSha);
    expect(requests(h, "riskClassifier")).toHaveLength(1);
  });

  it("a rule approval after a sync with no builder covers only the head the sync made", async () => {
    const h = await harness((hh) => commitOnMain(hh, "src/b.txt", "b\ntheirs\n"));
    const id = await create(h);
    // Stop at the second arrival at risk: the sync was verified and the approval carried.
    let risks = 0;
    await h.orchestrator.run(h.env.tenantId, id, {
      shouldContinue: (r) => {
        if (r.state === "risk") risks += 1;
        return risks < 2;
      },
    });
    expect(await stateOf(h, id)).toBe("risk");
    const record = await syncRecord(h, id, 2);
    const carried = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-3.json"));
    expect(carried).toMatchObject({ decidedBy: "rule", headSha: record.syncedHeadSha });

    // A rule verdict that names another head (here the reviewed one) is not merged.
    await h.runLog.writeJson(
      ref(h, id),
      "05-approve/verdict-3.json",
      { ...carried, headSha: record.reviewedHeadSha },
      "internal",
    );
    expect((await drive(h, id)).state).toBe("blocked");
    expect((await transitions(h, id)).at(-1)).toBe("risk->blocked");
    expect(
      (await runEvents(h, id)).some((e) =>
        e.note?.includes(
          `The approval of round 3 was carried to ${record.reviewedHeadSha}, not to the head the sync made`,
        ),
      ),
    ).toBe(true);
    expect(git(h.repo, "log", "--format=%s", "main")).not.toContain(`Merge ${id}`);
  });

  it("TO16: a move in another file is synced, verified, carried, gated for the new head, and merged", async () => {
    // The default branch moves while the reviewed head is classified.
    let classified = 0;
    const h: Harness = await harness(() => undefined, {
      extra: {
        riskClassifier: () => {
          classified += 1;
          if (classified === 1) commitOnMain(h, "src/b.txt", "b\ntheirs\n");
          return riskReply("low");
        },
      },
    });
    const id = await create(h);
    expect((await drive(h, id)).state).toBe("done");

    const reviewed = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.json"));
    const record = await syncRecord(h, id, 2);
    expect(record).toMatchObject({
      n: 1,
      round: 2,
      trigger: "risk",
      kind: "clean",
      status: "verified",
      reviewedHeadSha: reviewed.headSha,
      reviewedRound: 1,
      mine: ["src/a.txt"],
      theirs: ["src/b.txt"],
      common: [],
      conflicts: [],
      builder: false,
    });
    const synced = record.syncedHeadSha as string;
    expect(git(h.repo, "rev-list", "--parents", "-n", "1", synced).split(" ")).toHaveLength(3);
    expect(git(h.repo, "log", "-1", "--format=%s", synced)).toBe(
      `Sync ${id} with main at ${record.defaultSha.slice(0, 12)}`,
    );

    // The round the sync opened, the code-written build report, and the carried approval.
    expect(VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-2.json"))).toMatchObject({
      decision: "changes_requested",
      decidedBy: "factory",
      headSha: reviewed.headSha,
    });
    expect(await readJson(h, id, "02-build/R2-a1/build-report.json")).toMatchObject({
      status: "completed",
      headShaBefore: reviewed.headSha,
      headShaAfter: synced,
    });
    expect(await readJson(h, id, "03-verify/R2-a1/ci-report.json")).toMatchObject({
      passed: true,
      headSha: synced,
    });
    expect(VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-3.json"))).toMatchObject({
      decision: "approve",
      decidedBy: "rule",
      headSha: synced,
    });

    // The classifier ran again for the synced head; no reviewer ran after round 1.
    expect(requests(h, "riskClassifier")).toHaveLength(2);
    for (const machine of ["securityReviewer", "codeReviewer"]) {
      expect(requests(h, machine)).toHaveLength(1);
    }
    expect(requests(h, "builder")).toHaveLength(1);

    // Both checks are kept; the latest names the sync and the new head.
    const checks = await gateChecks(h, id);
    expect(checks[0]).toMatchObject({ headSha: reviewed.headSha, blockers: ["base_moved"] });
    expect(checks[0]?.sync).toBeUndefined();
    expect(checks.at(-1)).toMatchObject({
      headSha: synced,
      conclusion: "success",
      sync: {
        n: 1,
        round: 2,
        kind: "clean",
        defaultSha: record.defaultSha,
        reviewedHeadSha: reviewed.headSha,
      },
    });
    expect(RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json")).headSha).toBe(
      synced,
    );

    expect(await transitions(h, id)).toEqual(
      expect.arrayContaining(["risk->verifying", "verifying->risk", "risk->automerge"]),
    );
    expect((await transitions(h, id)).some((t) => t.endsWith("->human_review"))).toBe(false);
    expect(git(h.repo, "rev-parse", "main^2")).toBe(synced);
    expect(fileAt(h.repo, "main", "src/a.txt", git)).toBe("a\nmine");
    expect(fileAt(h.repo, "main", "src/b.txt", git)).toBe("b\ntheirs");
    expect((await runState(h, id)).syncCount).toBe(1);
    expect(h.notifier.notices.some((n) => n.message.startsWith("Synced with main at "))).toBe(true);
  });

  /** Both sides add a dependency: the task `left`, the default branch `right` (case c). */
  async function depsHarness(): Promise<Harness> {
    const h: Harness = await makeHarness({
      config: autoMergeConfig(),
      repoFiles: DEPS_REPO_FILES,
      claims: true,
      handlers: {
        ...turnHandlers({
          "T-0001": {
            files: ["package.json", "src/a.txt"],
            builder: dependencyBuilder("left", "src/a.txt"),
          },
        }),
        codeReviewer: () => {
          if (!git(h.repo, "log", "--format=%s", "main").includes("chore: add right")) {
            addDependency(h.repo, "right");
            git(h.repo, "add", "-A");
            git(h.repo, "commit", "-m", "chore: add right");
          }
          return reviewerReply();
        },
      },
    });
    harnesses.push(h);
    return h;
  }

  it("TO16 (shared files): package.json is combined, the lockfile regenerated and committed, the approval carried", async () => {
    const h = await depsHarness();
    const id = await create(h);
    // Rule M3: a dependency change is medium risk, so the synced head waits for the Operator.
    expect((await drive(h, id)).state).toBe("human_review");
    const record = await syncRecord(h, id, 2);
    expect(record).toMatchObject({
      kind: "shared",
      status: "verified",
      builder: false,
      common: ["package-lock.json", "package.json"],
      shared: [
        { path: "package-lock.json", rule: "lockfile", result: "regenerated" },
        {
          path: "package.json",
          rule: "package_json",
          result: "combined",
          detail: "added dependencies: left",
        },
      ],
      install: { command: "node tools/lock.js", exitCode: 0 },
    });
    const synced = record.syncedHeadSha as string;
    expect(git(h.repo, "log", "-1", "--format=%s", synced)).toBe(
      `chore(${id}): regenerate the lockfile after the sync`,
    );
    const pkg = JSON.parse(fileAt(h.repo, synced, "package.json", git)) as {
      dependencies: Record<string, string>;
    };
    expect(Object.keys(pkg.dependencies).sort()).toEqual(["left", "right"]);
    const lock = JSON.parse(fileAt(h.repo, synced, "package-lock.json", git)) as {
      packages: Record<string, unknown>;
    };
    expect(Object.keys(lock.packages).sort()).toEqual([
      "",
      "node_modules/left",
      "node_modules/right",
    ]);
    expect(
      (await h.runLog.readText(ref(h, id), "06-risk/sync/round-2/install.log")) ?? "",
    ).toContain("$ node tools/lock.js");
    expect(await readJson(h, id, "03-verify/R2-a1/ci-report.json")).toMatchObject({
      passed: true,
      headSha: synced,
    });
    expect(
      RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json")),
    ).toMatchObject({
      headSha: synced,
      risk: "medium",
      blockers: ["risk_medium"],
      sync: { kind: "shared", n: 1 },
    });
  });

  it("TO21: past sync.maxPerTask the task waits at human_review with base_moved", async () => {
    const config: FactoryConfig = { ...autoMergeConfig(), sync: { maxPerTask: 1 } };
    const h = await harness((hh) => commitOnMain(hh, "src/b.txt", "b\ntheirs\n"), { config });
    // The default branch moves again while the synced head is verified.
    const mergeState = h.host.mergeState.bind(h.host);
    let again = false;
    h.host.mergeState = async (ws, check) => {
      if (!again) {
        again = true;
        commitOnMain(h, "docs/guide.md", "# Guide\nagain\n");
      }
      return mergeState(ws, check);
    };
    const id = await create(h);
    const record = await drive(h, id);
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(
      /^Risk low, not merged automatically: the default branch moved since this change started \(synced 1 time already\)\. Waiting for your review/,
    );
    expect(
      RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json")),
    ).toMatchObject({ conclusion: "action_required", blockers: ["base_moved"] });
    expect(await h.runLog.list(ref(h, id), "06-risk/sync/round-4/")).toEqual([]);
    expect((await runState(h, id)).syncCount).toBe(1);
  });

  describe("TO22: the switches", () => {
    const syncCases: [string, Partial<Parameters<typeof makeHarness>[0]>][] = [
      ["sync.enabled false", { config: { ...autoMergeConfig(), sync: { enabled: false } } }],
      ["APPTORIA_SYNC=off", { envVars: { APPTORIA_SYNC: "off" } }],
      [
        "files.sync false",
        {
          repoFiles: {
            ...TURN_REPO_FILES,
            "brain/factory.json": `${JSON.stringify({ stack: "web", files: { sync: false } })}\n`,
          },
        },
      ],
    ];
    for (const [name, options] of syncCases) {
      it(`${name}: a moved default branch waits for the Operator as in milestone 6`, async () => {
        const h = await harness((hh) => commitOnMain(hh, "src/b.txt", "b\ntheirs\n"), options);
        const id = await create(h);
        const record = await drive(h, id);
        expect(record.state).toBe("human_review");
        expect(record.note).toMatch(
          /^Risk low, not merged automatically: the default branch moved since this change started\. Waiting/,
        );
        expect(await h.runLog.list(ref(h, id), "06-risk/sync/")).toEqual([]);
        expect(
          RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json")).blockers,
        ).toEqual(["base_moved"]);
      });
    }

    const turnCases: [string, Partial<Parameters<typeof makeHarness>[0]>][] = [
      ["turns.enabled false", { config: { ...autoMergeConfig(), turns: { enabled: false } } }],
      ["APPTORIA_TURNS=off", { envVars: { APPTORIA_TURNS: "off" } }],
      [
        "files.turns false",
        {
          repoFiles: {
            ...TURN_REPO_FILES,
            "brain/factory.json": `${JSON.stringify({ stack: "web", files: { turns: false } })}\n`,
          },
        },
      ],
    ];
    for (const [name, options] of turnCases) {
      it(`${name}: every plan builds at once with no claim row`, async () => {
        const h = await harness(() => undefined, options);
        const [t1, t2] = [await create(h), await create(h)];
        expect((await drive(h, t1, "verifying")).state).toBe("verifying");
        // T2 lists no file of T1, but with turns on it would still hold a row.
        expect((await drive(h, t2, "verifying")).state).toBe("verifying");
        expect(
          await claimsOf(h).list(h.env.tenantId, {
            statuses: ["waiting", "holding", "released"],
          }),
        ).toEqual([]);
        for (const id of [t1, t2]) {
          expect((await transitions(h, id)).some((t) => t.includes("awaiting_turn"))).toBe(false);
        }
      });
    }
  });

  it("TO24: automerge finds the default branch moved: back to risk, synced, merged", async () => {
    const h = await harness(() => undefined);
    const readiness = h.host.mergeReadiness.bind(h.host);
    let calls = 0;
    h.host.mergeReadiness = async (project, input) => {
      calls += 1;
      // The third call is the fresh check of automerge (the first two are the risk step's).
      if (calls === 3) commitOnMain(h, "src/b.txt", "b\ntheirs\n");
      return readiness(project, input);
    };
    const id = await create(h);
    expect((await drive(h, id)).state).toBe("done");
    expect(await transitions(h, id)).toEqual(
      expect.arrayContaining(["risk->automerge", "automerge->risk", "risk->verifying"]),
    );
    expect(
      (await h.store.events(h.env.tenantId, id)).find((e) => e.from === "automerge"),
    ).toMatchObject({ to: "risk", note: "The default branch moved; syncing" });
    const record = await syncRecord(h, id, 2);
    expect(record).toMatchObject({ trigger: "automerge", kind: "clean", status: "verified" });
    expect(git(h.repo, "rev-parse", "main^2")).toBe(record.syncedHeadSha);
  });

  it("TO24: with the merge lock held by another process the task is deferred and merges later", async () => {
    const config: FactoryConfig = { ...autoMergeConfig(), sync: { lockWaitMs: 100 } };
    const h = await harness(() => undefined, { config, ledger: true });
    const locks = new FsProjectLocks({ dir: join(h.env.home, "locks") });
    const held = await locks.acquire(
      { tenantId: h.env.tenantId, projectId: h.project.projectId },
      "merge",
      0,
    );
    expect(held).toBeDefined();
    const id = await create(h);
    const parked = await drive(h, id);
    expect(parked.state).toBe("automerge");
    expect(
      (await runEvents(h, id)).some((e) =>
        e.note?.includes(`Not merged yet: ${MERGE_BUSY_REASON}`),
      ),
    ).toBe(true);
    const deferred = await h.store.get(h.env.tenantId, id);
    expect(deferred?.notBefore).toBeDefined();
    await held?.release();
    expect((await drive(h, id)).state).toBe("done");
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toMatch(new RegExp(`^Merge ${id}: `));
  });

  describe("TO25: a crash at each step boundary of the sync", () => {
    type Wrap = (h: Harness) => Harness;
    /** Throws once right after `what` happened, as a process killed there. */
    const cases: [string, Wrap][] = [
      [
        "after sync.json (started)",
        (h) =>
          h.reopen({
            wrapRunLog: crashOnce((p, v) => p.endsWith("sync.json") && statusOf(v) === "started"),
          }),
      ],
      [
        "with the merge staged",
        (h) => {
          const c = h.reopen();
          const conclude = c.host.concludeMerge.bind(c.host);
          let thrown = false;
          c.host.concludeMerge = async (ws, input) => {
            if (!thrown) {
              thrown = true;
              throw new Error("killed");
            }
            return conclude(ws, input);
          };
          return c;
        },
      ],
      [
        "after the merge commit",
        (h) =>
          h.reopen({
            wrapRunLog: crashOnce((p, v) => p.endsWith("sync.json") && statusOf(v) === "merged"),
          }),
      ],
      [
        "after the verdict of the sync round",
        (h) => h.reopen({ wrapRunLog: crashOnce((p) => p === "05-approve/verdict-2.json") }),
      ],
    ];
    it("during the install", async () => {
      const h = await depsHarness();
      const id = await create(h);
      expect((await drive(h, id, "risk")).state).toBe("risk");
      const run = LocalCommandRunner.prototype.run;
      let killed = false;
      LocalCommandRunner.prototype.run = async function (this: LocalCommandRunner, input) {
        if (!killed && input.command === "node tools/lock.js") {
          killed = true;
          throw new Error("killed");
        }
        return run.call(this, input);
      };
      try {
        await expect(drive(h, id)).rejects.toThrow("killed");
      } finally {
        LocalCommandRunner.prototype.run = run;
      }
      expect((await drive(h, id)).state).toBe("human_review");
      const record = await syncRecord(h, id, 2);
      expect(record).toMatchObject({ n: 1, status: "verified", install: { exitCode: 0 } });
      const branch = (await runState(h, id)).workspace?.branch as string;
      const subjects = git(h.repo, "log", "--format=%s", branch).split("\n");
      expect(subjects.filter((s) => s.startsWith(`Sync ${id} `))).toHaveLength(1);
      expect(subjects.filter((s) => s.startsWith(`chore(${id}): regenerate`))).toHaveLength(1);
      expect((await runState(h, id)).syncCount).toBe(1);
    });

    for (const [name, wrap] of cases) {
      it(name, async () => {
        const h = await harness((hh) => commitOnMain(hh, "src/b.txt", "b\ntheirs\n"));
        const id = await create(h);
        expect((await drive(h, id, "risk")).state).toBe("risk");
        const crashing = wrap(h);
        await expect(crashing.orchestrator.run(h.env.tenantId, id)).rejects.toThrow("killed");
        await crashing.close();
        expect((await drive(h, id)).state).toBe("done");
        const record = await syncRecord(h, id, 2);
        expect(record).toMatchObject({ n: 1, status: "verified", builder: false });
        expect(await h.runLog.list(ref(h, id), "06-risk/sync/round-")).toEqual([
          "06-risk/sync/round-2/combine.json",
          "06-risk/sync/round-2/sync.json",
        ]);
        expect((await runState(h, id)).syncCount).toBe(1);
        const syncs = git(h.repo, "log", "--format=%s", "main").split("\n");
        expect(syncs.filter((s) => s.startsWith(`Sync ${id} `))).toHaveLength(1);
        expect(git(h.repo, "rev-parse", "main^2")).toBe(record.syncedHeadSha);
      });
    }
  });
});

function statusOf(value: unknown): unknown {
  return (value as { status?: unknown } | undefined)?.status;
}

function crashOnce(when: (path: string, value: unknown) => boolean) {
  let done = false;
  return (inner: import("@apptoria/core").RunLog): import("@apptoria/core").RunLog => ({
    ...inner,
    writeJson: async (r, p, value, audience) => {
      await inner.writeJson(r, p, value, audience);
      if (!done && when(p, value)) {
        done = true;
        throw new Error("killed");
      }
    },
    writeText: (...a) => inner.writeText(...a),
    writeBytes: (...a) => inner.writeBytes(...a),
    readJson: (...a) => inner.readJson(...a),
    readText: (...a) => inner.readText(...a),
    appendLine: (...a) => inner.appendLine(...a),
    list: (...a) => inner.list(...a),
    localDir: (...a) => inner.localDir(...a),
    acquireLock: (...a) => inner.acquireLock(...a),
  });
}
