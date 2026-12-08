import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MergeDecisionSchema,
  RiskGateCheckSchema,
  type RunLog,
  RunStateSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeHandler,
  InProcessTaskRunner,
  localLiveness,
  SqliteRunnerRegistry,
  SystemClock,
} from "../../adapters/src/index.js";
import { isRunnable, runLoop, runnerSettings } from "../src/index.js";
import {
  autoMergeConfig,
  buildStep,
  COPY_CHANGE_FILES,
  expectOnlyLowAutoMerges,
  git,
  type Harness,
  makeHarness,
  makeProductRepo,
  readJson,
  ref,
  SCHEMA_CHANGE_FILES,
  simpleHandlers,
  startTask,
  stateSequence,
  writeIn,
} from "./helpers.js";

const OPERATOR = "operator";
let autoMergesSeen = 0;

/** A run log that throws once, right after the `n`-th write of `path`. */
function crashAfter(path: string, n = 1): (inner: RunLog) => RunLog {
  let seen = 0;
  return (inner) => ({
    ...inner,
    writeJson: async (r, p, value, audience) => {
      await inner.writeJson(r, p, value, audience);
      if (p === path && ++seen === n) throw new Error("simulated crash");
    },
    writeText: (...args) => inner.writeText(...args),
    writeBytes: (...args) => inner.writeBytes(...args),
    readJson: (...args) => inner.readJson(...args),
    readText: (...args) => inner.readText(...args),
    appendLine: (...args) => inner.appendLine(...args),
    list: (...args) => inner.list(...args),
    localDir: (...args) => inner.localDir(...args),
    acquireLock: (...args) => inner.acquireLock(...args),
  });
}

function commitOnMain(h: Harness, file: string, text: string): void {
  writeIn(h.repo, file, text);
  git(h.repo, "add", "-A");
  git(h.repo, "commit", "-m", `chore: edit ${file}`);
}

async function workspaceOf(h: Harness, id: string) {
  const ws = RunStateSchema.parse(await readJson(h, id, "run.json")).workspace;
  if (!ws) throw new Error("no workspace");
  return ws;
}

describe("automatic merge (milestone 4 WP5b)", { timeout: 180_000 }, () => {
  const harnesses: Harness[] = [];
  const registries: SqliteRunnerRegistry[] = [];
  afterEach(async () => {
    for (const registry of registries.splice(0)) await registry.close();
    for (const h of harnesses.splice(0)) {
      autoMergesSeen += await expectOnlyLowAutoMerges(h);
      await h.dispose();
    }
  });
  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }
  const copyHarness = (extra: Partial<Parameters<typeof makeHarness>[0]> = {}) =>
    harness({
      config: autoMergeConfig(),
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
      ...extra,
    });

  it("O2: a copy change runs from queued to done with no Operator call and merges into main", async () => {
    const h = await copyHarness();
    const mainBefore = git(h.repo, "rev-parse", "main");
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("done");
    expect((await stateSequence(h, id)).slice(-6)).toEqual([
      "approving",
      "risk",
      "automerge",
      "merged",
      "learning",
      "done",
    ]);
    const events = await h.store.events(h.env.tenantId, id);
    const merged = events.find((e) => e.to === "merged");
    expect(merged?.note).toMatch(
      /^Merged automatically into main as [0-9a-f]{12} \(risk low\)\. Nothing was pushed$/,
    );

    // The default branch has the merge commit of the reviewed head.
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe(
      `Merge ${id}: Add a greeting helper`,
    );
    expect(git(h.repo, "rev-parse", "main^1")).toBe(mainBefore);
    const decision = MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"));
    expect(decision).toMatchObject({
      decision: "auto_merged",
      decidedBy: "factory",
      role: "factory",
      risk: {
        final: "low",
        rules: "low",
        model: "low",
        modelStatus: "classified",
        gate: "success",
      },
      merge: { baseBranch: "main", strategy: "merge_commit" },
    });
    expect(git(h.repo, "rev-parse", "main")).toBe(decision.merge?.mergeSha);
    expect(git(h.repo, "rev-parse", "main^2")).toBe(decision.headSha);
    expect(
      RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json")),
    ).toMatchObject({
      name: "risk-gate",
      conclusion: "success",
      risk: "low",
      blockers: [],
      headSha: decision.headSha,
      baseBranch: "main",
      title: "Risk: low. Merges automatically.",
    });
    // The worktree and the branch are gone; nothing was pushed (the repo has no remote).
    const ws = await workspaceOf(h, id);
    expect(existsSync(ws.path)).toBe(false);
    expect(git(h.repo, "branch", "--list", ws.branch)).toBe("");
    expect(git(h.repo, "remote")).toBe("");
    expect(git(h.repo, "status", "--porcelain")).toBe("");
    expect(h.notifier.notices.map((n) => n.message)).toContain(merged?.note ?? "");
    expect(h.notifier.notices.at(-1)?.message).toBe("Done: merged. Merged; nothing to record");
  });

  it("O7: a dirty main tree refuses the merge, keeps everything, and approve merges after the fix", async () => {
    const h = await copyHarness();
    writeIn(h.repo, "README.md", "# Edited by hand\n");
    const mainBefore = git(h.repo, "rev-parse", "main");
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(
      /^Automatic merge refused \(dirty\): .*Nothing was lost: branch factory\/T-0001-[a-z-]+ is intact$/,
    );
    expect((await stateSequence(h, id)).slice(-3)).toEqual(["risk", "automerge", "human_review"]);
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    const ws = await workspaceOf(h, id);
    expect(existsSync(ws.path)).toBe(true);
    expect(git(h.repo, "rev-parse", ws.branch)).toMatch(/^[0-9a-f]{40}$/);
    expect(h.notifier.notices.at(-1)).toMatchObject({ level: "warn", message: record.note });
    // The decision was recorded before the merge was tried.
    expect(MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"))).toMatchObject(
      { decision: "auto_merged" },
    );

    git(h.repo, "checkout", "--", "README.md");
    const approved = await h.orchestrator.approveChange(h.env.tenantId, id, {
      decidedBy: OPERATOR,
    });
    expect(approved.status).toBe("merged");
    expect(MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"))).toMatchObject(
      { decision: "approved", role: "operator", risk: { final: "low", gate: "success" } },
    );
    expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("done");
  });

  it("O7: a conflict and a moved task branch refuse the merge and leave main untouched", async () => {
    // Conflict: main gains a conflicting file right before the merge (after the gate passed).
    const conflict = await copyHarness();
    const merge = conflict.host.merge.bind(conflict.host);
    conflict.host.merge = async (project, input) => {
      commitOnMain(conflict, "src/components/Welcome.tsx", "export const Welcome = 1;\n");
      return merge(project, input);
    };
    const mainTip = () => git(conflict.repo, "rev-parse", "main");
    const a = await startTask(conflict, "Change the welcome text");
    expect(a.record.state).toBe("human_review");
    expect(a.record.note).toMatch(/^Automatic merge refused \(conflict\): /);
    expect(git(conflict.repo, "log", "-1", "--format=%s", mainTip())).toBe(
      "chore: edit src/components/Welcome.tsx",
    );
    expect(git(conflict.repo, "status", "--porcelain")).toBe("");
    expect(existsSync((await workspaceOf(conflict, a.id)).path)).toBe(true);

    // Moved branch: the task branch gains a commit right before the merge.
    const moved = await copyHarness();
    const mergeMoved = moved.host.merge.bind(moved.host);
    let wsPath = "";
    moved.host.merge = async (project, input) => {
      writeIn(wsPath, "late.txt", "late\n");
      git(wsPath, "add", "-A");
      git(wsPath, "commit", "-m", "chore: late");
      return mergeMoved(project, input);
    };
    const created = await moved.orchestrator.createTask({
      text: "Change the welcome text",
      project: moved.project,
    });
    const mainBefore = git(moved.repo, "rev-parse", "main");
    const ensure = moved.host.ensureWorkspace.bind(moved.host);
    moved.host.ensureWorkspace = async (project, input) => {
      const ws = await ensure(project, input);
      wsPath = ws.path;
      return ws;
    };
    const b = await moved.orchestrator.run(moved.env.tenantId, created.task.id);
    expect(b.state).toBe("human_review");
    expect(b.note).toMatch(/^Automatic merge refused \(branch_moved\): /);
    expect(git(moved.repo, "rev-parse", "main")).toBe(mainBefore);
  });

  // Milestone 7: with the merge-time sync off (APPTORIA_SYNC), a moved default branch waits for
  // the Operator as before; with it on, e2e-sync.test.ts covers the sync.
  it("O8: a commit on main before classification gives base_moved", async () => {
    const h = await harness({
      config: autoMergeConfig(),
      envVars: { APPTORIA_SYNC: "off" },
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        codeReviewer: () => {
          commitOnMain(h, "docs/notes.md", "# Notes\n");
          return { structuredOutput: { summary: "Reviewed.", findings: [] } };
        },
      },
    });
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(
      /^Risk low, not merged automatically: the default branch moved since this change started\. Waiting for your review/,
    );
    expect((await stateSequence(h, id)).slice(-2)).toEqual(["risk", "human_review"]);
    expect(
      RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json")),
    ).toMatchObject({ conclusion: "action_required", risk: "low", blockers: ["base_moved"] });
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe("chore: edit docs/notes.md");
  });

  it("O8: a commit on main between risk and automerge is caught by handleAutomerge", async () => {
    const h = await copyHarness({ envVars: { APPTORIA_SYNC: "off" } });
    const readiness = h.host.mergeReadiness.bind(h.host);
    let calls = 0;
    h.host.mergeReadiness = async (project, input) => {
      calls += 1;
      if (calls === 2) commitOnMain(h, "docs/notes.md", "# Notes\n");
      return readiness(project, input);
    };
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(/^Risk low, not merged automatically: the default branch moved/);
    expect((await stateSequence(h, id)).slice(-3)).toEqual(["risk", "automerge", "human_review"]);
    const checks = ((await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "")
      .split("\n")
      .filter((l) => l.includes("Risk gate "));
    expect(checks).toHaveLength(2);
    expect(
      RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json")),
    ).toMatchObject({ conclusion: "action_required", blockers: ["base_moved"] });
    expect(await readJson(h, id, "06-risk/decision.json")).toBeUndefined();
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe("chore: edit docs/notes.md");
  });

  it("O9: a crash after risk.json is written does not run the classifier again", async () => {
    const h = await copyHarness({ wrapRunLog: crashAfter("06-risk/risk.json") });
    const created = await h.orchestrator.createTask({
      text: "Change the welcome text",
      project: h.project,
    });
    const id = created.task.id;
    await expect(h.orchestrator.run(h.env.tenantId, id)).rejects.toThrow("simulated crash");
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("risk");
    const second = h.reopen();
    harnesses.push(second);
    expect((await second.orchestrator.run(second.env.tenantId, id)).state).toBe("done");
    expect(second.runner.requests.filter((r) => r.machine === "riskClassifier")).toHaveLength(0);
  });

  it("O9: a crash after the decision and before the merge merges on the rerun", async () => {
    const h = await copyHarness({ wrapRunLog: crashAfter("06-risk/decision.json") });
    const created = await h.orchestrator.createTask({
      text: "Change the welcome text",
      project: h.project,
    });
    const id = created.task.id;
    const mainBefore = git(h.repo, "rev-parse", "main");
    await expect(h.orchestrator.run(h.env.tenantId, id)).rejects.toThrow("simulated crash");
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("automerge");
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    const second = h.reopen();
    harnesses.push(second);
    expect((await second.orchestrator.run(second.env.tenantId, id)).state).toBe("done");
    expect(git(h.repo, "rev-parse", "main^1")).toBe(mainBefore);
    expect(
      MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json")).merge,
    ).toBeDefined();
  });

  it("O9: a crash after the merge and before the move finishes on the rerun", async () => {
    // The second write of decision.json is the one with the merge.
    const h = await copyHarness({ wrapRunLog: crashAfter("06-risk/decision.json", 2) });
    const created = await h.orchestrator.createTask({
      text: "Change the welcome text",
      project: h.project,
    });
    const id = created.task.id;
    await expect(h.orchestrator.run(h.env.tenantId, id)).rejects.toThrow("simulated crash");
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("automerge");
    const mergeSha = git(h.repo, "rev-parse", "main");
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe(
      `Merge ${id}: Add a greeting helper`,
    );
    const second = h.reopen();
    harnesses.push(second);
    expect((await second.orchestrator.run(second.env.tenantId, id)).state).toBe("done");
    expect(git(h.repo, "rev-parse", "main")).toBe(mergeSha);
    const ws = await workspaceOf(h, id);
    expect(existsSync(ws.path)).toBe(false);
    expect(git(h.repo, "branch", "--list", ws.branch)).toBe("");
  });

  it("O9: a crash after the merge and before the decision update finds already_merged", async () => {
    const h = await copyHarness();
    const merge = h.host.merge.bind(h.host);
    let crash = true;
    h.host.merge = async (project, input) => {
      const result = await merge(project, input);
      if (crash) {
        crash = false;
        throw new Error("simulated crash");
      }
      return result;
    };
    const created = await h.orchestrator.createTask({
      text: "Change the welcome text",
      project: h.project,
    });
    const id = created.task.id;
    await expect(h.orchestrator.run(h.env.tenantId, id)).rejects.toThrow("simulated crash");
    const mergeSha = git(h.repo, "rev-parse", "main");
    expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("done");
    expect(git(h.repo, "rev-parse", "main")).toBe(mergeSha);
    expect(MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"))).toMatchObject(
      { decision: "auto_merged", merge: { mergeSha } },
    );
  });

  it("O13: host.merge is called only in handlers/merge.ts, commitFiles also by the sync", () => {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    const merges: string[] = [];
    const commits: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) walk(path);
        else if (name.endsWith(".ts")) {
          const text = readFileSync(path, "utf8");
          if (/\bhost\.merge\b|\.merge\(\s*project\b/.test(text)) merges.push(path);
          if (/\bcommitFiles\b/.test(text)) commits.push(path);
        }
      }
    };
    walk(join(root, "orchestrator", "src"));
    walk(join(root, "cli", "src"));
    const rel = (list: string[]) =>
      list.map((p) => p.replaceAll("\\", "/").replace(/^.*packages\//, "")).sort();
    expect(rel(merges)).toEqual(["orchestrator/src/handlers/merge.ts"]);
    // Milestone 7 design 8.2: the lockfile commit after a sync reuses commitFiles.
    expect(rel(commits)).toEqual([
      "orchestrator/src/handlers/merge.ts",
      "orchestrator/src/sync/sync.ts",
    ]);
  });

  it("O15: through the runner, a copy change ends done and a schema change waits holding no slot", {
    timeout: 120_000,
  }, async () => {
    const copy = buildStep(COPY_CHANGE_FILES);
    const schema = buildStep(SCHEMA_CHANGE_FILES);
    const builder: FakeHandler = (req, i) => (req.taskId === "T-0001" ? copy : schema)(req, i);
    const h = await harness({ config: autoMergeConfig(), handlers: simpleHandlers(builder) });
    const second = await h.projects.upsert({
      tenantId: h.env.tenantId,
      projectId: "two",
      location: makeProductRepo(join(h.base, "two")),
    });
    const ids: string[] = [];
    for (const project of [h.project, second]) {
      const { task } = await h.orchestrator.createTask({ text: "Change the product", project });
      await h.store.enqueue(h.env.tenantId, task.id);
      ids.push(task.id);
    }
    const registry = new SqliteRunnerRegistry({ path: h.env.dbPath });
    registries.push(registry);
    const liveness = localLiveness();
    await registry.register(
      {
        runnerId: "r-m4",
        tenantId: h.env.tenantId,
        host: liveness.host,
        pid: process.pid,
        build: "test",
        slots: 2,
      },
      () => true,
    );
    const logs: string[] = [];
    const reason = await runLoop(
      {
        tenantId: h.env.tenantId,
        runnerId: "r-m4",
        host: liveness.host,
        queue: h.store,
        store: h.store,
        registry,
        runner: new InProcessTaskRunner({
          queue: h.store,
          run: (tenantId, taskId, options) => h.orchestrator.run(tenantId, taskId, options),
          isRunnable,
        }),
        notifier: h.notifier,
        clock: new SystemClock(),
        orchestrator: h.orchestrator,
        settings: { ...runnerSettings(h.config), pollMs: 20 },
        liveness: (now) => localLiveness(now),
        log: (line) => logs.push(line),
      },
      { once: true },
    );
    expect(reason).toBe("idle");
    const [copyRecord, schemaRecord] = await Promise.all(
      ids.map((id) => h.store.get(h.env.tenantId, id)),
    );
    expect(copyRecord?.state, logs.join("\n")).toBe("done");
    expect(schemaRecord?.state, logs.join("\n")).toBe("human_review");
    expect(schemaRecord?.note).toMatch(/^Risk high: /);
    expect(await h.store.activeCount(h.env.tenantId)).toBe(0);
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toMatch(/^Merge T-0001: /);
    expect(git(second.location, "log", "-1", "--format=%s", "main")).toBe("chore: init");
  });

  it("O16: every automatic merge recorded in this file was low risk", () => {
    // O2, both O9 reruns, the already_merged rerun, and O15 merged on their own.
    expect(autoMergesSeen).toBeGreaterThanOrEqual(5);
  });
});
