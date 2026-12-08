import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { RunStateSchema, TurnStartSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler } from "../../adapters/src/index.js";
import {
  autoMergeConfig,
  git,
  type Harness,
  makeHarness,
  readJson,
  ref,
  removeTemp,
  spec,
} from "./helpers.js";
import {
  appendLine,
  claimsOf,
  create,
  gate,
  leasesOf,
  runEvents,
  stateOf,
  type TestRunner,
  TURN_REPO_FILES,
  testRunner,
  transitions,
  turnHandlers,
  waitFor,
} from "./turn-helpers.js";

/**
 * Milestone 7 test TO1, the first Done criterion (design 15.1): two tasks that touch the same
 * file. "The second waits without using a slot, starts from the updated default branch after the
 * first merges, and both reach the default branch with no conflict for the Operator to resolve."
 */

describe("the first Done criterion of milestone 7 (TO1)", { timeout: 300_000 }, () => {
  let h: Harness | undefined;
  let runner: TestRunner | undefined;
  afterEach(async () => {
    await runner?.close();
    await h?.dispose();
    runner = undefined;
    h = undefined;
  });

  it("TO1: two tasks that touch the same file", async () => {
    const t1Gate = gate();
    const t3Gate = gate();
    let t3Arrived = false;
    let t2Head = "";
    let t2Tip = "";
    const live = () => (h as Harness).store.liveLeases((h as Harness).env.tenantId);
    const t1Builder: FakeHandler = async (req, i) => {
      await t1Gate.promise;
      return appendLine("docs/guide.md", "one")(req, i);
    };
    const t2Builder: FakeHandler = async (req, i) => {
      t2Head = git(req.cwd, "rev-parse", "HEAD");
      t2Tip = git((h as Harness).repo, "rev-parse", "main");
      return appendLine("docs/guide.md", "two")(req, i);
    };
    const t3Builder: FakeHandler = async (req, i) => {
      t3Arrived = true;
      await t3Gate.promise;
      return appendLine("src/b.txt", "three")(req, i);
    };
    h = await makeHarness({
      config: autoMergeConfig(),
      repoFiles: TURN_REPO_FILES,
      claims: true,
      handlers: turnHandlers({
        "T-0001": { files: ["docs/guide.md"], builder: t1Builder },
        "T-0002": {
          files: ["docs/guide.md"],
          builder: t2Builder,
          // T2's plan is ready only once T1 holds the file, so the order is fixed.
          plans: [
            async () => {
              const hh = h as Harness;
              await waitFor(
                async () => (await claimsOf(hh).get(ref(hh, "T-0001"))) !== undefined,
                "the claim of T-0001",
              );
              return spec(1, { affectedFiles: ["docs/guide.md"] });
            },
          ],
        },
        "T-0003": { files: ["src/b.txt"], builder: t3Builder },
      }),
    });
    const claims = claimsOf(h);
    runner = await testRunner(h, 2);
    const tenant = h.env.tenantId;

    // 1. T1 and T2 go to the runner; tick until T1 builds and T2 has settled.
    const t1 = await create(h);
    const t2 = await create(h);
    await h.store.enqueue(tenant, t1);
    await h.store.enqueue(tenant, t2);
    await runner.until(
      async () =>
        (await stateOf(h as Harness, t1)) === "building" &&
        (await stateOf(h as Harness, t2)) === "awaiting_turn" &&
        (await live()).every((l) => l.taskId !== t2),
      "T1 building and T2 waiting",
    );

    // 2. T2 waits, named and noticed; one live lease, T1's.
    expect((await h.store.get(tenant, t2))?.note).toBe(
      `Waits for its turn behind ${t1}: docs/guide.md`,
    );
    expect((await claims.list(tenant)).map((c) => [c.taskId, c.status])).toEqual([
      [t1, "holding"],
      [t2, "waiting"],
    ]);
    expect((await live()).map((l) => l.taskId)).toEqual([t1]);
    expect(await transitions(h, t2)).toContain("plan_ready->awaiting_turn");
    const waits = h.notifier.notices.filter(
      (n) => n.taskId === t2 && n.level === "info" && n.message.startsWith("Waits for its turn"),
    );
    expect(waits).toHaveLength(1);
    expect(waits[0]?.message).toContain(`behind ${t1} (building): docs/guide.md`);

    // 3. An unrelated T3 is claimed and builds while T2 waits: two leases, neither T2's.
    const t3 = await create(h);
    await h.store.enqueue(tenant, t3);
    await runner.until(() => t3Arrived, "T3 building");
    expect((await live()).map((l) => l.taskId).sort()).toEqual([t1, t3]);
    expect(await stateOf(h, t2)).toBe("awaiting_turn");

    // 4. T1 builds, merges on its own, and is done; T2's turn comes.
    t1Gate.open();
    await runner.until(async () => (await stateOf(h as Harness, t1)) === "done", "T1 done");
    await runner.until(
      async () => (await stateOf(h as Harness, t2)) !== "awaiting_turn",
      "T2 out of awaiting_turn",
    );
    const t2Claim = await claims.get(ref(h, t2));
    expect(t2Claim?.status).toBe("holding");
    expect(t2Claim?.turnAt).toBeDefined();
    expect(
      (await h.store.events(tenant, t2)).find((e) => e.from === "awaiting_turn"),
    ).toMatchObject({ to: "building", note: `Its turn came: ${t1} merged` });

    // 7 (first part). T2 builds and merges on its own.
    await runner.until(async () => (await stateOf(h as Harness, t2)) === "done", "T2 done");

    // 5. T2 started from the default branch with T1's merge, and the builder heard about it.
    expect(t2Head).toBe(t2Tip);
    const state = RunStateSchema.parse(await readJson(h, t2, "run.json"));
    expect(state.workspace?.baseSha).toBe(t2Head);
    expect(git(h.repo, "log", "-1", "--format=%s", t2Head)).toMatch(new RegExp(`^Merge ${t1}: `));
    expect(TurnStartSchema.parse(await readJson(h, t2, "01-spec/turn.json"))).toMatchObject({
      waited: true,
      behind: [t1],
      refreshed: true,
      startBaseSha: t2Head,
      changed: [{ path: "docs/guide.md", status: "modified" }],
      invalid: [],
    });
    const request = h.runner.requests.find((r) => r.machine === "builder" && r.taskId === t2);
    expect(request?.prompt).toContain("<changed_since_plan>");
    expect(request?.prompt).toMatch(/^\+one$/m);

    // 6. Nothing was spent and no lease was held between the two transitions.
    const events = await h.store.events(tenant, t2);
    const waitAt = events.find((e) => e.to === "awaiting_turn")?.at as string;
    const turnAt = events.find((e) => e.from === "awaiting_turn")?.at as string;
    const between = (at: string) => at > waitAt && at < turnAt;
    expect(
      (await runEvents(h, t2)).filter((e) => e.type === "step_started" && between(e.at)),
    ).toEqual([]);
    for (const lease of leasesOf(h, t2)) {
      expect(between(lease.claimedAt)).toBe(false);
      if (lease.claimedAt < waitAt) expect((lease.releasedAt ?? "9") < turnAt).toBe(true);
    }

    // 7. Its branch was up to date: no sync, and no human_review for T1 or T2.
    expect(await h.runLog.list(ref(h, t2), "06-risk/sync/")).toEqual([]);
    for (const id of [t1, t2]) {
      expect((await transitions(h, id)).some((m) => m.endsWith("->human_review"))).toBe(false);
    }

    // T3 merges last. Without the merge-time sync of WP4 its branch is behind the default branch,
    // so the gate sends it to the Operator, who approves it.
    t3Gate.open();
    await runner.until(async () => {
      const s = await stateOf(h as Harness, t3);
      // The worker's lease ends after its run let go of the task lock.
      const settled = (await live()).every((l) => l.taskId !== t3);
      return settled && (s === "human_review" || s === "done");
    }, "T3 finished or waiting for the Operator");
    if ((await stateOf(h, t3)) === "human_review") {
      const approved = await h.orchestrator.approveChange(tenant, t3, { decidedBy: "operator" });
      expect(approved.status).toBe("merged");
    }
    await runner.until(async () => (await stateOf(h as Harness, t3)) === "done", "T3 done");
    await runner.drain();

    // 8. Both lines and T3's file are on the default branch; the tests pass at the tip; every
    // claim is released; nothing is blocked or waits for the Operator.
    const guide = git(h.repo, "show", "main:docs/guide.md").replace(/\r\n/g, "\n");
    expect(guide).toBe("# Guide\none\ntwo");
    expect(git(h.repo, "show", "main:src/b.txt").replace(/\r\n/g, "\n")).toBe("b\nthree");
    const tip = join(h.base, "tip");
    git(h.repo, "worktree", "add", "--detach", tip, "main");
    try {
      execFileSync(process.execPath, ["--test"], { cwd: tip, stdio: "pipe" });
    } finally {
      // Windows may hold the folder briefly; a folder left in the temp tree is harmless.
      try {
        git(h.repo, "worktree", "remove", "--force", tip);
      } catch {
        removeTemp(tip);
      }
    }
    expect(await claims.list(tenant)).toEqual([]);
    expect(
      (await claims.list(tenant, { statuses: ["released"] })).map((c) => [
        c.taskId,
        c.releaseReason,
      ]),
    ).toEqual([
      [t1, "merged"],
      [t2, "merged"],
      [t3, "merged"],
    ]);
    for (const record of await h.store.list(tenant)) {
      expect(record.state).toBe("done");
    }
  });
});
