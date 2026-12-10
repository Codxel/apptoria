import { execFileSync } from "node:child_process";
import { join } from "node:path";
import {
  MergeDecisionSchema,
  RiskGateCheckSchema,
  RiskSchema,
  RunStateSchema,
  SyncRecordSchema,
  VerdictSchema,
} from "@apptoria/core";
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
  riskReply,
} from "./helpers.js";
import {
  claimsOf,
  create,
  DEPS_REPO_FILES,
  dependencyBuilder,
  fileAt,
  stateOf,
  type TestRunner,
  testRunner,
  transitions,
  turnHandlers,
  waitFor,
} from "./turn-helpers.js";

/**
 * Milestone 7 test TO2, the second Done criterion (design 15.2): two tasks that each only add a
 * dependency. "They run at the same time and both reach the default branch, with the lockfile
 * regenerated and the tests passing."
 */

const OPERATOR = "operator";

describe("the second Done criterion of milestone 7 (TO2)", { timeout: 300_000 }, () => {
  let h: Harness | undefined;
  let runner: TestRunner | undefined;
  afterEach(async () => {
    await runner?.close();
    await h?.dispose();
    runner = undefined;
    h = undefined;
  });

  it("TO2: two tasks that each only add a dependency", async () => {
    const arrived = new Set<string>();
    let together = false;
    const meet =
      (inner: FakeHandler): FakeHandler =>
      async (req, i) => {
        arrived.add(req.taskId);
        await waitFor(() => arrived.size === 2, "both builders");
        const live = await (h as Harness).store.liveLeases((h as Harness).env.tenantId);
        if (live.length === 2) together = true;
        return inner(req, i);
      };
    h = await makeHarness({
      config: autoMergeConfig(),
      repoFiles: DEPS_REPO_FILES,
      claims: true,
      handlers: {
        ...turnHandlers({
          "T-0001": {
            files: ["package.json", "src/a.txt"],
            builder: meet(dependencyBuilder("left", "src/a.txt")),
          },
          "T-0002": {
            files: ["package.json", "src/b.txt"],
            builder: meet(dependencyBuilder("right", "src/b.txt")),
          },
        }),
        riskClassifier: () => riskReply("low"),
      },
    });
    const tenant = h.env.tenantId;
    runner = await testRunner(h, 2);
    const live = () => (h as Harness).store.liveLeases(tenant);

    // 1. Both hold their files (the only common plan path is the shared package.json) and build
    // at the same time; neither ever waits.
    const [t1, t2] = [await create(h), await create(h)];
    await h.store.enqueue(tenant, t1);
    await h.store.enqueue(tenant, t2);
    await runner.until(async () => {
      const states = [await stateOf(h as Harness, t1), await stateOf(h as Harness, t2)];
      return states.every((s) => s === "human_review") && (await live()).length === 0;
    }, "both at human_review");
    expect(together).toBe(true);
    expect(
      (await claimsOf(h).list(tenant))
        .map((c) => [c.taskId, c.status, c.entries.map((e) => e.path)])
        // The claim order follows which task planned first.
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      [t1, "holding", ["src/a.txt"]],
      [t2, "holding", ["src/b.txt"]],
    ]);
    for (const id of [t1, t2]) {
      expect((await transitions(h, id)).some((t) => t.includes("awaiting_turn"))).toBe(false);
    }

    // 2. Both wait at human_review with risk medium (rule M3: a dependency change).
    for (const id of [t1, t2]) {
      expect(RiskSchema.parse(await readJson(h, id, "06-risk/risk.json")).final).toBe("medium");
    }
    const reviewed = VerdictSchema.parse(await readJson(h, t2, "05-approve/verdict-1.json"));

    // 3. The first approval merges: the default branch had not moved.
    const first = await h.orchestrator.approveChange(tenant, t1, { decidedBy: OPERATOR });
    expect(first.status).toBe("merged");
    await runner.until(async () => (await stateOf(h as Harness, t1)) === "done", "T1 done");

    // 4. The second approval syncs first.
    const before = h.runner.requests.length;
    const second = await h.orchestrator.approveChange(tenant, t2, { decidedBy: OPERATOR });
    expect(second.status).toBe("syncing");
    expect(RunStateSchema.parse(await readJson(h, t2, "run.json")).pendingApproval).toMatchObject({
      decidedBy: OPERATOR,
      reviewedHeadSha: reviewed.headSha,
      risk: "medium",
    });
    await runner.until(async () => (await stateOf(h as Harness, t2)) === "done", "T2 done");
    await runner.drain();

    // 5. The sync record: shared files only, combined and regenerated, no builder.
    const record = SyncRecordSchema.parse(await readJson(h, t2, "06-risk/sync/round-2/sync.json"));
    expect(record).toMatchObject({
      kind: "shared",
      trigger: "approve",
      status: "verified",
      common: ["package-lock.json", "package.json"],
      shared: [
        { path: "package-lock.json", rule: "lockfile", result: "regenerated" },
        {
          path: "package.json",
          rule: "package_json",
          result: "combined",
          detail: "added dependencies: right",
        },
      ],
      builder: false,
      install: { command: "node tools/lock.js", exitCode: 0 },
    });
    const log = (await h.runLog.readText(ref(h, t2), "06-risk/sync/round-2/install.log")) ?? "";
    expect(log).toContain("$ node tools/lock.js");
    expect(log).toContain("exit 0");

    // 6. The synced head holds both dependencies and a lockfile that names both; the round
    // verdicts; no reviewer, approver, or builder ran after the approval; one classifier call.
    const synced = record.syncedHeadSha as string;
    const pkg = JSON.parse(fileAt(h.repo, synced, "package.json", git)) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies).toEqual({
      left: "file:./vendor/left",
      right: "file:./vendor/right",
    });
    const lock = JSON.parse(fileAt(h.repo, synced, "package-lock.json", git)) as {
      packages: Record<string, unknown>;
    };
    expect(Object.keys(lock.packages).sort()).toEqual([
      "",
      "node_modules/left",
      "node_modules/right",
    ]);
    expect(VerdictSchema.parse(await readJson(h, t2, "05-approve/verdict-2.json")).decidedBy).toBe(
      "factory",
    );
    expect(VerdictSchema.parse(await readJson(h, t2, "05-approve/verdict-3.json"))).toMatchObject({
      decision: "approve",
      decidedBy: "rule",
      headSha: synced,
    });
    const after = h.runner.requests.slice(before).filter((r) => r.taskId === t2);
    expect(after.map((r) => r.machine).filter((m) => m !== "brainWriter")).toEqual([
      "riskClassifier",
    ]);

    // 7. The tests ran on the combined tree.
    expect(await readJson(h, t2, "03-verify/R2-a1/ci-report.json")).toMatchObject({
      passed: true,
      headSha: synced,
    });

    // 8. The gate check of the synced head, and the Operator's decision that names both heads.
    const checks = ((await h.runLog.readText(ref(h, t2), "06-risk/risk-gates.jsonl")) ?? "")
      .split(/\r?\n/)
      .filter((l) => l.trim() !== "")
      .map((l) => RiskGateCheckSchema.parse(JSON.parse(l)));
    expect(checks.at(-1)).toMatchObject({
      headSha: synced,
      conclusion: "action_required",
      blockers: ["risk_medium"],
      sync: { n: 1, round: 2, kind: "shared", reviewedHeadSha: reviewed.headSha },
    });
    expect(MergeDecisionSchema.parse(await readJson(h, t2, "06-risk/decision.json"))).toMatchObject(
      {
        decision: "approved",
        role: "operator",
        decidedBy: OPERATOR,
        headSha: synced,
        carriedFromHeadSha: reviewed.headSha,
      },
    );

    // 9. The default branch: both dependencies, the regenerated lockfile, both source changes,
    // passing tests, and two task merges. Nothing was blocked; the Operator ran two commands.
    expect(JSON.parse(fileAt(h.repo, "main", "package.json", git)).dependencies).toEqual(
      pkg.dependencies,
    );
    expect(fileAt(h.repo, "main", "package-lock.json", git)).toBe(
      fileAt(h.repo, synced, "package-lock.json", git),
    );
    expect(fileAt(h.repo, "main", "src/a.txt", git)).toBe("uses left");
    expect(fileAt(h.repo, "main", "src/b.txt", git)).toBe("uses right");
    // Milestone 8 item 24: the merge messages hold no task id.
    const subjects = git(h.repo, "log", "--first-parent", "--format=%s", "main").split("\n");
    expect(subjects.filter((s) => s.startsWith("Merge: "))).toHaveLength(2);
    expect(subjects.join("\n")).not.toMatch(/T-\d{3,}/);
    const tip = join(h.base, "tip");
    git(h.repo, "worktree", "add", "--detach", tip, "main");
    try {
      execFileSync(process.execPath, ["tools/lock.js"], { cwd: tip, stdio: "pipe" });
      execFileSync(process.execPath, ["--test"], { cwd: tip, stdio: "pipe" });
    } finally {
      // Windows may hold the folder briefly; a folder left in the temp tree is harmless.
      try {
        git(h.repo, "worktree", "remove", "--force", tip);
      } catch {
        removeTemp(tip);
      }
    }
    for (const record of await h.store.list(tenant)) {
      expect(record.state).toBe("done");
      expect((await transitions(h, record.task.id)).some((t) => t.endsWith("->blocked"))).toBe(
        false,
      );
    }
  });
});
