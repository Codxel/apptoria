import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  BrainDecisionSchema,
  BrainGateCheckSchema,
  type FailureStore,
  isCurrentDecision,
  parseDecision,
  parseLesson,
  type RunLog,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  type FakeHandler,
  FsProjectLocks,
  InProcessTaskRunner,
  localLiveness,
  SqliteRunnerRegistry,
  SystemClock,
} from "../../adapters/src/index.js";
import { isRunnable, LearnRefusedError, runLoop, runnerSettings } from "../src/index.js";
import {
  buildStep,
  COPY_CHANGE_FILES,
  git,
  type Harness,
  makeHarness,
  makeProductRepo,
  readJson,
  ScriptedChannel,
  simpleHandlers,
  startTask,
  testConfig,
  writeIn,
  writerReply,
} from "./helpers.js";
import {
  ANSWER_JSON_FILE,
  askingHandlers,
  brainLeftovers,
  DECISION_TITLE,
  decisionEntry,
  expectNoLearningBlock,
  expectOnlyAutoEntries,
  glossaryEntry,
  LESSON_TITLE,
  learningConfig,
  learningOf,
  lessonEntry,
  proposalOf,
  refusedPushBuilder,
  runStateOf,
  writerCalls,
} from "./learning-helpers.js";

const OPERATOR = "operator";

/** A run log that throws once, right after the first write of `path`. */
function crashAfter(path: string): (inner: RunLog) => RunLog {
  let seen = false;
  return (inner) => ({
    ...inner,
    writeJson: async (r, p, value, audience) => {
      await inner.writeJson(r, p, value, audience);
      if (p === path && !seen) {
        seen = true;
        throw new Error("simulated crash");
      }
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

/** The lesson the writer proposes for the first refused push of the task. */
const lessonWriter: FakeHandler = (req) => writerReply([lessonEntry(`${req.taskId}#1`)]);

function brainMerges(h: Harness): string[] {
  return git(h.repo, "log", "--format=%s", "main")
    .split("\n")
    .filter((s) => s.startsWith("Merge project notes"));
}

function lessonFiles(h: Harness): string[] {
  const out = git(h.repo, "ls-tree", "--name-only", "main", "brain/lessons/");
  return out === "" ? [] : out.split("\n");
}

describe("the learning step and brain changes (milestone 5 WP5)", { timeout: 180_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) {
      await expectOnlyAutoEntries(h);
      await expectNoLearningBlock(h);
      await h.dispose();
    }
  });
  const harness = async (options: Parameters<typeof makeHarness>[0]) => {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  };

  it("O3: a lesson from two refused calls applies on its own", async () => {
    const h = await harness({
      config: learningConfig(),
      failures: true,
      handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter },
    });
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("done");
    expect(record.note).toBe("Merged; recorded 1 lesson");
    const learning = await learningOf(h, id);
    expect(learning).toMatchObject({ status: "proposed", signals: ["failures"] });

    const proposal = await proposalOf(h, id);
    const entry = proposal.entries[0];
    expect(entry).toMatchObject({ id: "E1", kind: "lesson", level: "auto", status: "applied" });
    const path = entry?.applied?.path ?? "";
    expect(path).toMatch(/^brain\/lessons\/\d{4}-\d{2}-\d{2}-T-0001-do-not-push-from-a-task\.md$/);
    const text = git(h.repo, "show", `main:${path}`);
    const lesson = parseLesson(text, "project", path);
    expect(lesson).toMatchObject({ title: LESSON_TITLE, status: "active", appliesTo: ["builder"] });
    expect(lesson.trigger).toBe(entry?.trigger);
    expect(text).toContain("Bash refused by B");
    expect(brainMerges(h)).toEqual(["Merge project notes from T-0001"]);
    expect(git(h.repo, "status", "--porcelain")).toBe("");
    expect(brainLeftovers(h)).toBe("");

    const decision = BrainDecisionSchema.parse(await readJson(h, id, "07-learning/decision.json"));
    expect(decision).toMatchObject({
      decision: "auto_applied",
      decidedBy: "factory",
      role: "factory",
      entryIds: ["E1"],
    });
    expect(decision.merge?.mergeSha).toBe(git(h.repo, "rev-parse", "main"));
    const check = BrainGateCheckSchema.parse(await readJson(h, id, "07-learning/brain-gate.json"));
    expect(check).toMatchObject({ conclusion: "success", blockers: [], files: [path] });
    expect(check.headSha).toBe(decision.headSha);

    const stored = await (h.failures as FailureStore).list(h.env.tenantId, {});
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ learnedBy: id, lessonPath: path });
    expect(await expectOnlyAutoEntries(h)).toBe(1);
  });

  it("O5: a task with nothing to learn from makes no writer call", async () => {
    const h = await harness({
      config: learningConfig(),
      failures: true,
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
    });
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("done");
    expect(record.note).toBe("Merged; nothing to record");
    expect(writerCalls(h)).toBe(0);
    expect(await readJson(h, id, "07-learning/round-1/meta.json")).toBeUndefined();
    expect(await learningOf(h, id)).toMatchObject({ status: "nothing_to_learn", signals: [] });
    expect(await readJson(h, id, "07-learning/input.json")).toBeDefined();
  });

  describe("O4: switches", () => {
    const offCases: [
      string,
      (h: Harness) => void,
      Record<string, unknown>,
      Record<string, string>?,
    ][] = [
      ["config learning.enabled false", () => undefined, { enabled: false }],
      [
        "APPTORIA_LEARNING off",
        (h) => {
          (h.env as { learningOff: boolean }).learningOff = true;
        },
        {},
      ],
      [
        "the product's learning.enabled false",
        () => undefined,
        {},
        { "brain/factory.json": '{ "learning": { "enabled": false } }\n' },
      ],
    ];
    for (const [name, tweak, learning, repoFiles] of offCases) {
      it(`${name} ends done with no model call`, async () => {
        const h = await harness({
          config: learningConfig(learning),
          failures: true,
          ...(repoFiles ? { repoFiles } : {}),
          handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter },
        });
        tweak(h);
        const { id, record } = await startTask(h, "Change the welcome text");
        expect(record.state).toBe("done");
        expect(record.note).toBe("Merged; learning is off");
        expect(writerCalls(h)).toBe(0);
        expect((await learningOf(h, id)).status).toBe("off");
      });
    }

    const waitCases: [
      string,
      {
        config?: ReturnType<typeof learningConfig>;
        tweak?: (h: Harness) => void;
        repoFiles?: Record<string, string>;
        autoMerge?: boolean;
        merged: boolean;
      },
    ][] = [
      ["learning.autoApply false", { config: learningConfig({ autoApply: false }), merged: true }],
      ["risk.autoMerge false", { config: learningConfig({}, testConfig()), merged: false }],
      [
        "APPTORIA_AUTO_MERGE off",
        {
          tweak: (h) => {
            (h.env as { autoMergeOff: boolean }).autoMergeOff = true;
          },
          merged: false,
        },
      ],
      [
        "the product's risk.autoMerge false",
        {
          repoFiles: { "brain/factory.json": '{ "risk": { "autoMerge": false } }\n' },
          merged: false,
        },
      ],
      ["run.json autoMerge false", { autoMerge: false, merged: false }],
    ];
    for (const [name, c] of waitCases) {
      it(`${name} leaves the lesson waiting, and applyBrain applies it`, async () => {
        const h = await harness({
          config: c.config ?? learningConfig(),
          failures: true,
          ...(c.repoFiles ? { repoFiles: c.repoFiles } : {}),
          handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter },
        });
        c.tweak?.(h);
        const created = await h.orchestrator.createTask({
          text: "Change the welcome text",
          project: h.project,
          ...(c.autoMerge === false ? { autoMerge: false } : {}),
        });
        const id = created.task.id;
        let record = await h.orchestrator.run(h.env.tenantId, id);
        if (!c.merged) {
          expect(record.state).toBe("human_review");
          const approved = await h.orchestrator.approveChange(h.env.tenantId, id, {
            decidedBy: OPERATOR,
          });
          expect(approved.status).toBe("merged");
          record = await h.orchestrator.run(h.env.tenantId, id);
        }
        expect(record.state).toBe("done");
        expect(record.note).toBe(
          "Merged; 1 lesson waits for your approval: apptoria brain show T-0001",
        );
        const before = git(h.repo, "rev-parse", "main");
        expect((await proposalOf(h, id)).entries[0]?.status).toBe("pending_apply");
        expect(brainMerges(h)).toEqual([]);

        const applied = await h.orchestrator.applyBrain(h.env.tenantId, id, {
          decidedBy: OPERATOR,
          only: "pending_apply",
        });
        expect(applied.status).toBe("applied");
        expect(git(h.repo, "rev-parse", "main^1")).toBe(before);
        expect((await proposalOf(h, id)).entries[0]).toMatchObject({
          status: "applied",
          applied: { by: OPERATOR },
        });
        const decision = BrainDecisionSchema.parse(
          await readJson(h, id, "07-learning/decision.json"),
        );
        expect(decision).toMatchObject({ decision: "approved", role: "operator" });
        const check = BrainGateCheckSchema.parse(
          await readJson(h, id, "07-learning/brain-gate.json"),
        );
        expect(check.blockers).toEqual(["auto_apply_off"]);
      });
    }
  });

  describe("O6: the writer cannot answer", () => {
    const refusedRun = () => ({
      outcome: "invalid_output" as const,
      cause: "tool_refused" as const,
      structuredOutput: undefined,
      errors: ["the result has no structured output"],
      deniedToolCalls: [
        {
          tool: "StructuredOutput",
          ruleId: "engine_permission",
          reason: "the engine's permission mode refused this tool",
        },
      ],
    });
    const cases: [string, FakeHandler, string, number][] = [
      [
        "an invalid answer twice",
        () => writerReply([decisionEntry({ kind: "answer", ref: "R9/Q9" })]),
        "model_output",
        2,
      ],
      ["a refusal", () => ({ outcome: "refusal" as const, errors: ["refused"] }), "refusal", 1],
      ["a refused structured answer", refusedRun, "tool_refused", 1],
    ];
    for (const [name, writer, cause, runs] of cases) {
      it(`${name} ends done with learning failed, and learn runs once as a probe`, async () => {
        const handlers = { ...simpleHandlers(refusedPushBuilder), brainWriter: writer };
        const h = await harness({ config: learningConfig(), failures: true, handlers });
        const { id, record } = await startTask(h, "Change the welcome text");
        expect(record.state).toBe("done");
        expect(record.note).toContain(`Merged; learning failed (`);
        expect(record.note).toContain("Retry: apptoria brain learn T-0001");
        expect(writerCalls(h)).toBe(runs);
        const learning = await learningOf(h, id);
        expect(learning.status).toBe("failed");
        const state = await runStateOf(h, id);
        expect(state.lastFailure).toMatchObject({ step: "learn", machine: "brainWriter" });
        const failures = await (h.failures as FailureStore).list(h.env.tenantId, {});
        const stepFailed = failures.find((f) => f.kind === "step_failed");
        expect(stepFailed?.step).toBe("learn");
        if (cause === "tool_refused") expect(stepFailed?.class).toBe("defect");
        expect(
          h.notifier.notices.some((n) => n.level === "warn" && n.message.includes("learn")),
        ).toBe(true);

        // `brain learn` with a writer that answers now: one engine run (a probe).
        const again = h.reopen({ handlers: { ...handlers, brainWriter: lessonWriter } });
        const relearned = await again.orchestrator.learn(h.env.tenantId, id, { by: OPERATOR });
        expect(writerCalls(again)).toBe(1);
        expect(relearned.status).toBe("proposed");
        expect((await runStateOf(h, id)).lastFailure).toBeUndefined();
        expect((await h.store.get(h.env.tenantId, id))?.state).toBe("done");
        await again.close();
      });
    }

    it("no budget left skips the writer without blocking; learn needs more budget", async () => {
      const handlers = { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter };
      const h = await harness({
        config: learningConfig({}, testConfig()),
        failures: true,
        handlers,
      });
      const created = await h.orchestrator.createTask({
        text: "Change the welcome text",
        project: h.project,
      });
      const id = created.task.id;
      expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("human_review");
      await h.store.patchTask(h.env.tenantId, id, { budgetUsd: 0.05 });
      await h.orchestrator.approveChange(h.env.tenantId, id, { decidedBy: OPERATOR });
      const record = await h.orchestrator.run(h.env.tenantId, id);
      expect(record.state).toBe("done");
      expect(record.note).toMatch(/^Merged; not learned: /);
      expect((await learningOf(h, id)).status).toBe("skipped_budget");
      expect(writerCalls(h)).toBe(0);

      await expect(h.orchestrator.learn(h.env.tenantId, id, { by: OPERATOR })).rejects.toThrow(
        LearnRefusedError,
      );
      const learned = await h.orchestrator.learn(h.env.tenantId, id, {
        by: OPERATOR,
        addBudgetUsd: 2,
      });
      expect(learned.status).toBe("proposed");
      expect(writerCalls(h)).toBe(1);
    });

    it("the daily cap defers the task at learning", async () => {
      const handlers = { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter };
      const base = learningConfig({}, testConfig());
      const h = await harness({
        config: { ...base, limits: { ...base.limits, dailyBudgetUsd: 5 } },
        failures: true,
        ledger: true,
        handlers,
      });
      const created = await h.orchestrator.createTask({
        text: "Change the welcome text",
        project: h.project,
      });
      const id = created.task.id;
      expect((await h.orchestrator.run(h.env.tenantId, id)).state).toBe("human_review");
      const now = new Date().toISOString();
      await h.ledger?.record([
        {
          tenantId: h.env.tenantId,
          taskId: "T-0999",
          projectId: "demo",
          machine: "builder",
          step: "build",
          model: "m",
          startedAt: now,
          finishedAt: now,
          costUsd: 10,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          result: "success",
        },
      ]);
      await h.orchestrator.approveChange(h.env.tenantId, id, { decidedBy: OPERATOR });
      const record = await h.orchestrator.run(h.env.tenantId, id);
      expect(record.state).toBe("learning");
      expect(writerCalls(h)).toBe(0);
    });
  });

  describe("O8: refusals leave the entries waiting and nothing behind", () => {
    const glossaryWriter: FakeHandler = (req) =>
      writerReply([lessonEntry(`${req.taskId}#1`), glossaryEntry()]);

    async function expectWaitingThenApply(h: Harness, id: string, mainBefore: string) {
      const record = await h.store.get(h.env.tenantId, id);
      expect(record?.state).toBe("done");
      expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
      expect(brainLeftovers(h)).toBe("");
      expect(existsSync(join(h.env.worktreesDir, "demo", "T-0001-brain"))).toBe(false);
      const proposal = await proposalOf(h, id);
      expect(proposal.entries.every((e) => e.status === "pending_apply")).toBe(true);
      expect(proposal.entries[0]?.statusNote).toMatch(/^Not applied \(/);
      return proposal;
    }

    it("a dirty main tree", async () => {
      const h = await harness({
        config: learningConfig(),
        failures: true,
        handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: glossaryWriter },
      });
      const merge = h.host.merge.bind(h.host);
      let mainAfterTask = "";
      h.host.merge = async (project, input) => {
        const result = await merge(project, input);
        if (!input.branch.startsWith("factory/brain/")) {
          mainAfterTask = git(h.repo, "rev-parse", "main");
          writeIn(h.repo, "README.md", "# Edited by hand\n");
        }
        return result;
      };
      const { id } = await startTask(h, "Change the welcome text");
      await expectWaitingThenApply(h, id, mainAfterTask);
      expect((await h.store.get(h.env.tenantId, id))?.note).toBe(
        "Merged; 1 lesson and 1 glossary term wait for your approval: apptoria brain show T-0001",
      );
      const failures = await (h.failures as FailureStore).list(h.env.tenantId, {});
      expect(failures.some((f) => f.kind === "merge_refused")).toBe(true);

      git(h.repo, "checkout", "--", "README.md");
      const applied = await h.orchestrator.applyBrain(h.env.tenantId, id, { decidedBy: OPERATOR });
      expect(applied.status).toBe("applied");
      expect(git(h.repo, "show", "main:brain/glossary.md")).toContain("- **Note**: A short text");
    });

    it("a hand edit of brain/glossary.md that conflicts", async () => {
      const h = await harness({
        config: learningConfig(),
        failures: true,
        repoFiles: { "brain/glossary.md": "# Glossary\n\n## Terms\n\n- **Order**: A request.\n" },
        handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: glossaryWriter },
      });
      const merge = h.host.merge.bind(h.host);
      let mainBefore = "";
      let edited = false;
      h.host.merge = async (project, input) => {
        if (input.branch.startsWith("factory/brain/") && !edited) {
          edited = true;
          writeIn(
            h.repo,
            "brain/glossary.md",
            "# Glossary\n\n## Terms\n\n- **Order**: A request.\n- **Driver**: A person.\n",
          );
          git(h.repo, "commit", "-am", "docs: glossary by hand");
          mainBefore = git(h.repo, "rev-parse", "main");
        }
        return merge(project, input);
      };
      const { id } = await startTask(h, "Change the welcome text");
      await expectWaitingThenApply(h, id, mainBefore);
      expect(git(h.repo, "status", "--porcelain")).toBe("");

      const applied = await h.orchestrator.applyBrain(h.env.tenantId, id, { decidedBy: OPERATOR });
      expect(applied.status).toBe("applied");
      const glossary = git(h.repo, "show", "main:brain/glossary.md");
      expect(glossary).toContain("- **Driver**: A person.");
      expect(glossary).toContain("- **Note**: A short text a user keeps.");
    });

    it("a held brain lock", async () => {
      const h = await harness({
        config: learningConfig(),
        failures: true,
        brainLockWaitMs: 200,
        handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: glossaryWriter },
      });
      const locks = new FsProjectLocks({ dir: join(h.env.home, "locks") });
      // Another process holds the lock: a pid lock of this process counts as held.
      const held = await locks.acquire({ tenantId: h.env.tenantId, projectId: "demo" }, "brain", 0);
      expect(held).toBeDefined();
      const merge = h.host.merge.bind(h.host);
      let mainAfterTask = "";
      h.host.merge = async (project, input) => {
        const result = await merge(project, input);
        mainAfterTask = git(h.repo, "rev-parse", "main");
        return result;
      };
      const { id } = await startTask(h, "Change the welcome text");
      const proposal = await expectWaitingThenApply(h, id, mainAfterTask);
      expect(proposal.entries[0]?.statusNote).toContain("busy");
      await held?.release();
      const applied = await h.orchestrator.applyBrain(h.env.tenantId, id, { decidedBy: OPERATOR });
      expect(applied.status).toBe("applied");
    });
  });

  describe("O9: re-entrancy", () => {
    it("a crash after proposal.json makes no second model call", async () => {
      const handlers = { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter };
      const h = await harness({
        config: learningConfig(),
        failures: true,
        handlers,
        wrapRunLog: crashAfter("07-learning/proposal.json"),
      });
      const created = await h.orchestrator.createTask({
        text: "Change the welcome text",
        project: h.project,
      });
      await expect(h.orchestrator.run(h.env.tenantId, created.task.id)).rejects.toThrow(
        "simulated crash",
      );
      expect(writerCalls(h)).toBe(1);
      const again = h.reopen();
      const record = await again.orchestrator.run(h.env.tenantId, created.task.id);
      expect(record.state).toBe("done");
      expect(record.note).toBe("Merged; recorded 1 lesson");
      expect(writerCalls(again)).toBe(0);
      expect(brainMerges(h)).toHaveLength(1);
      await again.close();
    });

    for (const when of ["before", "after"] as const) {
      it(`a crash ${when} the brain merge leaves one file and ends applied`, async () => {
        const handlers = { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter };
        const h = await harness({ config: learningConfig(), failures: true, handlers });
        const merge = h.host.merge.bind(h.host);
        h.host.merge = async (project, input) => {
          if (!input.branch.startsWith("factory/brain/")) return merge(project, input);
          if (when === "after") await merge(project, input);
          throw new Error("simulated crash");
        };
        const created = await h.orchestrator.createTask({
          text: "Change the welcome text",
          project: h.project,
        });
        const id = created.task.id;
        await expect(h.orchestrator.run(h.env.tenantId, id)).rejects.toThrow("simulated crash");
        expect(brainMerges(h)).toHaveLength(when === "after" ? 1 : 0);

        const again = h.reopen();
        const record = await again.orchestrator.run(h.env.tenantId, id);
        expect(record.state).toBe("done");
        expect(record.note).toBe("Merged; recorded 1 lesson");
        expect(writerCalls(again)).toBe(0);
        expect(brainMerges(h)).toHaveLength(1);
        expect(lessonFiles(h)).toHaveLength(1);
        expect(brainLeftovers(h)).toBe("");
        expect((await proposalOf(h, id)).entries[0]?.status).toBe("applied");
        await again.close();
      });
    }
  });

  it("O10: two tasks of one product apply decisions together with distinct numbers", async () => {
    const h = await harness({
      config: learningConfig({}, testConfig()),
      // Two tasks of one product on the same files: without the merge-time sync of milestone 7
      // the second approval merges the reviewed head as before.
      envVars: { APPTORIA_SYNC: "off" },
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        brainWriter: (req) =>
          writerReply([
            decisionEntry(
              { kind: "operator_comment", ref: "approve" },
              { title: `Decision of ${req.taskId}`, statement: `Rule settled in ${req.taskId}.` },
            ),
          ]),
      },
    });
    const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const { task } = await h.orchestrator.createTask({
        text: "Change the text",
        project: h.project,
      });
      expect((await h.orchestrator.run(h.env.tenantId, task.id)).state).toBe("human_review");
      ids.push(task.id);
    }
    for (const id of ids) {
      const approved = await h.orchestrator.approveChange(h.env.tenantId, id, {
        decidedBy: OPERATOR,
        comments: "Keep it this way.",
      });
      expect(approved.status).toBe("merged");
      const record = await h.orchestrator.run(h.env.tenantId, id);
      expect(record.note).toBe(
        `Merged; 1 decision waits for your approval: apptoria brain show ${id}`,
      );
      expect(git(h.repo, "log", "-1", "--format=%s", "main")).toMatch(/^Merge T-/);
    }
    const results = await Promise.all(
      ids.map((id) => h.orchestrator.applyBrain(h.env.tenantId, id, { decidedBy: OPERATOR })),
    );
    expect(results.map((r) => r.status)).toEqual(["applied", "applied"]);
    const files = git(h.repo, "ls-tree", "--name-only", "main", "brain/decisions/").split("\n");
    expect(files).toHaveLength(2);
    expect(files.map((f) => f.slice(0, 20)).sort()).toEqual([
      "brain/decisions/0001",
      "brain/decisions/0002",
    ]);
  });

  describe("O11: duplicates and supersedes", () => {
    it("a lesson with the same trigger, and one with 0.8 word overlap, are duplicates", async () => {
      const existing = "brain/lessons/2026-01-01-T-0000-keep-tests-small.md";
      const h = await harness({
        config: learningConfig(),
        failures: true,
        repoFiles: {
          [existing]:
            "# Keep each test file small\n\n- Status: active\n- Applies to: builder\n\n## Guidance\nKeep each test file small and focused on one module.\n",
        },
        handlers: {
          ...simpleHandlers(refusedPushBuilder),
          brainWriter: (req) =>
            writerReply(
              req.taskId === "T-0001"
                ? [lessonEntry(`${req.taskId}#1`)]
                : [
                    lessonEntry(`${req.taskId}#1`, { title: "Never push the task branch" }),
                    lessonEntry(`${req.taskId}#1`, {
                      title: "Keep each test file small",
                      statement: "Keep each test file small and focused on one module only.",
                      evidence: [{ kind: "failure", ref: `${req.taskId}#1` }],
                    }),
                  ],
            ),
        },
      });
      await startTask(h, "Change the welcome text");
      const mainBefore = git(h.repo, "rev-parse", "main");
      const second = await startTask(h, "Change the welcome text again");
      expect(second.record.state).toBe("done");
      expect(second.record.note).toBe("Merged; nothing new to record");
      const proposal = await proposalOf(h, second.id);
      expect(proposal.entries.map((e) => e.status)).toEqual(["duplicate", "duplicate"]);
      expect(proposal.entries[0]?.statusNote).toMatch(/^repeats brain\/lessons\/.*T-0001/);
      expect(proposal.entries[1]?.statusNote).toBe(`repeats ${existing}`);
      expect((await learningOf(h, second.id)).status).toBe("nothing_new");
      // Only the task's own merge: no brain commit.
      expect(git(h.repo, "rev-parse", "main^1")).toBe(mainBefore);
      expect(brainMerges(h)).toHaveLength(1);
    });

    it("supersedes rewrites the status line of the old decision", async () => {
      const old = "brain/decisions/0001-notes-in-a-database.md";
      const h = await harness({
        config: learningConfig({}, testConfig()),
        repoFiles: {
          [old]:
            "# 0001. Notes live in a database\n\n- Status: accepted\n- Tags: storage\n\n## Decision\n\nNotes live in Postgres.\n",
        },
        handlers: {
          ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
          brainWriter: () =>
            writerReply([
              decisionEntry({ kind: "operator_comment", ref: "approve" }, { supersedes: old }),
            ]),
        },
      });
      const { task } = await h.orchestrator.createTask({
        text: "Change the text",
        project: h.project,
      });
      await h.orchestrator.run(h.env.tenantId, task.id);
      await h.orchestrator.approveChange(h.env.tenantId, task.id, {
        decidedBy: OPERATOR,
        comments: "Use one JSON file from now on.",
      });
      await h.orchestrator.run(h.env.tenantId, task.id);
      const proposal = await proposalOf(h, task.id);
      expect(proposal.entries[0]).toMatchObject({ level: "approval", status: "pending_approval" });
      const applied = await h.orchestrator.applyBrain(h.env.tenantId, task.id, {
        decidedBy: OPERATOR,
      });
      expect(applied.status).toBe("applied");
      const oldText = git(h.repo, "show", `main:${old}`);
      const parsed = parseDecision(oldText, "project", old);
      expect(parsed?.status).toBe("superseded by 0002");
      expect(isCurrentDecision(parsed?.status ?? "")).toBe(false);
      const fresh = `brain/decisions/0002-${"notes-are-stored-in-one-json-file"}.md`;
      const text = git(h.repo, "show", `main:${fresh}`);
      expect(parseDecision(text, "project", fresh)).toMatchObject({
        id: "0002",
        title: DECISION_TITLE,
        status: "accepted",
      });
      expect(text).toContain("approved by the Operator");
    });
  });

  it("rejectBrain marks waiting entries rejected without git", async () => {
    const h = await harness({
      config: learningConfig({ autoApply: false }),
      failures: true,
      handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter },
    });
    const { id } = await startTask(h, "Change the welcome text");
    const before = git(h.repo, "rev-parse", "main");
    await expect(
      h.orchestrator.rejectBrain(h.env.tenantId, id, { decidedBy: OPERATOR, comments: " " }),
    ).rejects.toThrow(/needs comments/);
    const ids = await h.orchestrator.rejectBrain(h.env.tenantId, id, {
      decidedBy: OPERATOR,
      comments: "Pushing is already refused by policy.",
    });
    expect(ids).toEqual(["E1"]);
    expect((await proposalOf(h, id)).entries[0]?.status).toBe("rejected");
    expect(
      BrainDecisionSchema.parse(await readJson(h, id, "07-learning/decision.json")).decision,
    ).toBe("rejected");
    expect(git(h.repo, "rev-parse", "main")).toBe(before);
    expect(await h.orchestrator.applyBrain(h.env.tenantId, id, { decidedBy: OPERATOR })).toEqual({
      status: "nothing",
    });
  });

  describe("O18: caps", () => {
    it("61 active lessons retire the oldest unused one", async () => {
      const repoFiles: Record<string, string> = {};
      for (let i = 1; i <= 60; i++) {
        const day = String(i).padStart(2, "0");
        repoFiles[`brain/lessons/2026-01-${day.length > 2 ? day : day}-T-0000-old-${i}.md`] =
          `# Old lesson number ${i}\n\n- Status: active\n- Date: 2026-01-${String(Math.min(i, 28)).padStart(2, "0")}\n- Applies to: builder\n\n## Guidance\nOld guidance ${i} about topic${i}.\n`;
      }
      const h = await harness({
        config: learningConfig(),
        failures: true,
        repoFiles,
        handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter },
      });
      const { id, record } = await startTask(h, "Change the welcome text");
      expect(record.note).toBe("Merged; recorded 1 lesson");
      expect(lessonFiles(h)).toHaveLength(61);
      const statuses = lessonFiles(h).map(
        (p) => parseLesson(git(h.repo, "show", `main:${p}`), "project", p).status,
      );
      expect(statuses.filter((s) => s === "retired")).toHaveLength(1);
      expect(statuses.filter((s) => s === "active")).toHaveLength(60);
      const retired = lessonFiles(h).find(
        (p) => parseLesson(git(h.repo, "show", `main:${p}`), "project", p).status === "retired",
      );
      expect(retired).toContain("-old-1.md");
      const check = BrainGateCheckSchema.parse(
        await readJson(h, id, "07-learning/brain-gate.json"),
      );
      expect(check.conclusion).toBe("success");
    });

    it("a product with 20 waiting entries skips the writer", async () => {
      const h = await harness({
        config: learningConfig(),
        failures: true,
        brainIndex: true,
        handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: lessonWriter },
      });
      const at = new Date().toISOString();
      await h.brainIndex?.upsert(
        Array.from({ length: 20 }, (_, i) => ({
          tenantId: h.env.tenantId,
          taskId: "T-0900",
          entryId: `E${i + 1}`,
          projectId: "demo",
          layer: "project" as const,
          kind: "decision" as const,
          level: "approval" as const,
          status: "pending_approval" as const,
          title: `Waiting ${i + 1}`,
          updatedAt: at,
        })),
      );
      const { id, record } = await startTask(h, "Change the welcome text");
      expect(record.state).toBe("done");
      expect(record.note).toBe(
        "Merged; not learned: 20 brain entries of demo wait for your approval",
      );
      expect(writerCalls(h)).toBe(0);
      expect((await learningOf(h, id)).status).toBe("skipped_pending_limit");
    });

    it("a third decision in one answer is a validation error", async () => {
      const three = [1, 2, 3].map((n) =>
        decisionEntry({ kind: "request", ref: "task" }, { title: `Decision number ${n}` }),
      );
      const h = await harness({
        config: learningConfig(),
        failures: true,
        brainIndex: true,
        handlers: { ...simpleHandlers(refusedPushBuilder), brainWriter: () => writerReply(three) },
      });
      const { id, record } = await startTask(h, "Change the welcome text");
      expect(record.state).toBe("done");
      expect(record.note).toContain("learning failed (model_output)");
      expect(writerCalls(h)).toBe(2);
      expect(h.runner.requests.at(-1)?.prompt).toContain("3 decisions proposed; at most 2");
      expect(await readJson(h, id, "07-learning/proposal.json")).toBeUndefined();
    });
  });

  it("the entry index follows the proposal", async () => {
    const h = await harness({
      config: learningConfig({ autoApply: false }),
      failures: true,
      brainIndex: true,
      channel: new ScriptedChannel([ANSWER_JSON_FILE]),
      handlers: {
        ...askingHandlers(),
        brainWriter: () => writerReply([decisionEntry({ kind: "answer", ref: "R1/Q1" })]),
      },
    });
    const { id, record } = await startTask(h, "Add notes to the app");
    expect(record.state).toBe("done");
    const rows = await h.brainIndex?.list(h.env.tenantId, { projectId: "demo" });
    expect(rows?.map((r) => [r.taskId, r.entryId, r.kind, r.status])).toEqual([
      [id, "E1", "decision", "pending_approval"],
    ]);
    const proposal = await proposalOf(h, id);
    expect(proposal.entries[0]?.quotes).toEqual([
      'Question: "Where are notes stored?" Answer (operator): "In one JSON file"',
    ]);
    await h.orchestrator.applyBrain(h.env.tenantId, id, { decidedBy: OPERATOR });
    const after = await h.brainIndex?.list(h.env.tenantId, { projectId: "demo" });
    expect(after?.[0]).toMatchObject({ status: "applied" });
    expect(after?.[0]?.path).toMatch(/^brain\/decisions\/0001-notes-are-stored/);
  });

  it("O20: through the runner, two products end done and one has a merged lesson", async () => {
    const builder: FakeHandler = (req, i) =>
      (req.taskId === "T-0001" ? refusedPushBuilder : buildStep(COPY_CHANGE_FILES))(req, i);
    const h = await harness({
      config: learningConfig(),
      failures: true,
      handlers: { ...simpleHandlers(builder), brainWriter: lessonWriter },
    });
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
    try {
      const liveness = localLiveness();
      await registry.register(
        {
          runnerId: "r-learn",
          tenantId: h.env.tenantId,
          host: liveness.host,
          pid: process.pid,
          build: "test",
          slots: 2,
        },
        () => true,
      );
      const reason = await runLoop(
        {
          tenantId: h.env.tenantId,
          runnerId: "r-learn",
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
          log: () => undefined,
        },
        { once: true },
      );
      expect(reason).toBe("idle");
    } finally {
      await registry.close();
    }
    const records = await Promise.all(ids.map((id) => h.store.get(h.env.tenantId, id)));
    expect(records.map((r) => r?.state)).toEqual(["done", "done"]);
    expect(records[0]?.note).toBe("Merged; recorded 1 lesson");
    expect(records[1]?.note).toBe("Merged; nothing to record");
    expect(brainMerges(h)).toEqual(["Merge project notes from T-0001"]);
    expect(lessonFiles(h)).toHaveLength(1);
  });
});
