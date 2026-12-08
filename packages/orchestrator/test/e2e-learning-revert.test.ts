import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { BrainDecisionSchema, parseDecision, parseLesson, searchEntries } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { type FakeHandler, FileBrainReader } from "../../adapters/src/index.js";
import {
  buildStep,
  COPY_CHANGE_FILES,
  git,
  type Harness,
  makeHarness,
  makeProductRepo,
  readJson,
  simpleHandlers,
  startTask,
  testConfig,
  writeIn,
  writerReply,
} from "./helpers.js";
import {
  brainLeftovers,
  copyChange,
  decisionEntry,
  expectNoLearningBlock,
  expectOnlyAutoEntries,
  glossaryEntry,
  LESSON_GUIDANCE,
  learningConfig,
  lessonEntry,
  proposalOf,
  refusedPushBuilder,
} from "./learning-helpers.js";

/** Milestone 5 WP7: revert (O12) and factory-scope lessons (O16). */

const OPERATOR = "operator";

function systemOf(h: Harness, taskId: string, machine: string): string {
  const req = h.runner.requests.find((r) => r.taskId === taskId && r.machine === machine);
  if (!req) return "";
  return req.systemPrompt.kind === "custom"
    ? req.systemPrompt.text
    : (req.systemPrompt.append ?? "");
}

/** Every file under a folder, relative, with its text. */
function treeOf(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
      const child = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(child);
      else out[child] = readFileSync(join(dir, child), "utf8");
    }
  };
  walk("");
  return out;
}

describe("revert and factory-scope lessons (milestone 5 WP7)", { timeout: 180_000 }, () => {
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

  describe("O12: revert", () => {
    it("an applied lesson is retired and leaves the guidance of the next task", async () => {
      const h = await harness({
        config: learningConfig(),
        failures: true,
        handlers: {
          ...simpleHandlers((req, i) =>
            req.taskId === "T-0001"
              ? refusedPushBuilder(req, i)
              : buildStep(copyChange(req.taskId))(req, i),
          ),
          brainWriter: (req) =>
            req.taskId === "T-0001" ? writerReply([lessonEntry("T-0001#1")]) : writerReply(),
        },
      });
      const first = await startTask(h, "Change the welcome text");
      expect(first.record.note).toBe("Merged; recorded 1 lesson");
      const path = (await proposalOf(h, first.id)).entries[0]?.applied?.path ?? "";
      expect(path).not.toBe("");

      const reverted = await h.orchestrator.revertBrain(h.env.tenantId, first.id, {
        decidedBy: OPERATOR,
      });
      expect(reverted).toMatchObject({ status: "reverted", paths: { E1: path }, refused: [] });
      expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe(
        "Merge withdrawn project notes from T-0001",
      );
      // Never deleted: the file stays with its status retired.
      const text = git(h.repo, "show", `main:${path}`);
      expect(parseLesson(text, "project", path).status).toBe("retired");
      expect(text).toContain(LESSON_GUIDANCE);
      expect(git(h.repo, "status", "--porcelain")).toBe("");
      expect(brainLeftovers(h)).toBe("");
      const entry = (await proposalOf(h, first.id)).entries[0];
      expect(entry?.status).toBe("reverted");
      expect(entry?.applied?.path).toBe(path);
      const decision = BrainDecisionSchema.parse(
        await readJson(h, first.id, "07-learning/decision.json"),
      );
      expect(decision).toMatchObject({
        decision: "reverted",
        decidedBy: OPERATOR,
        role: "operator",
        entryIds: ["E1"],
      });
      expect(decision.merge?.mergeSha).toBe(git(h.repo, "rev-parse", "main"));
      // A second revert finds nothing applied.
      expect(
        await h.orchestrator.revertBrain(h.env.tenantId, first.id, { decidedBy: OPERATOR }),
      ).toEqual({ status: "nothing" });

      const second = await startTask(h, "Change the welcome text again");
      expect(second.record.state).toBe("done");
      expect(systemOf(h, second.id, "builder")).not.toContain(path);
    });

    it("an applied decision is withdrawn and the superseded one gets its status back", async () => {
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
              glossaryEntry(),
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
      const applied = await h.orchestrator.applyBrain(h.env.tenantId, task.id, {
        decidedBy: OPERATOR,
      });
      expect(applied.status).toBe("applied");
      const fresh = "brain/decisions/0002-notes-are-stored-in-one-json-file.md";
      expect(parseDecision(git(h.repo, "show", `main:${old}`), "project", old)?.status).toBe(
        "superseded by 0002",
      );
      expect(git(h.repo, "show", "main:brain/glossary.md")).toContain("- **Note**:");

      const reverted = await h.orchestrator.revertBrain(h.env.tenantId, task.id, {
        decidedBy: OPERATOR,
        comments: "We keep the database.",
      });
      expect(reverted.status).toBe("reverted");
      expect(parseDecision(git(h.repo, "show", `main:${fresh}`), "project", fresh)?.status).toBe(
        `withdrawn (${task.id} reverted)`,
      );
      expect(parseDecision(git(h.repo, "show", `main:${old}`), "project", old)?.status).toBe(
        "accepted",
      );
      const glossary = git(h.repo, "show", "main:brain/glossary.md");
      expect(glossary).not.toContain("- **Note**:");
      expect(glossary).toContain("## Terms");
      expect((await proposalOf(h, task.id)).entries.map((e) => e.status)).toEqual([
        "reverted",
        "reverted",
      ]);
      const lines = (
        (await h.runLog.readText(
          { tenantId: h.env.tenantId, taskId: task.id },
          "07-learning/decisions.jsonl",
        )) ?? ""
      )
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => BrainDecisionSchema.parse(JSON.parse(l)).decision);
      expect(lines.at(-1)).toBe("reverted");
      expect(lines).toContain("approved");
    });

    it("a file edited since is refused with the git commands and nothing changes", async () => {
      const h = await harness({
        config: learningConfig(),
        failures: true,
        handlers: {
          ...simpleHandlers(refusedPushBuilder),
          brainWriter: (req) => writerReply([lessonEntry(`${req.taskId}#1`)]),
        },
      });
      const { id } = await startTask(h, "Change the welcome text");
      const path = (await proposalOf(h, id)).entries[0]?.applied?.path ?? "";
      writeIn(h.repo, path, `${git(h.repo, "show", `main:${path}`)}\nEdited by hand.\n`);
      git(h.repo, "commit", "-qam", "edit the lesson");
      const before = git(h.repo, "rev-parse", "main");

      const result = await h.orchestrator.revertBrain(h.env.tenantId, id, { decidedBy: OPERATOR });
      expect(result.status).toBe("refused");
      if (result.status !== "refused") return;
      expect(result.reason).toBe("changed");
      expect(result.refused).toHaveLength(1);
      expect(result.refused[0]).toMatchObject({ entryId: "E1", path });
      expect(result.refused[0]?.detail).toContain("changed since it was applied");
      expect(result.refused[0]?.commands).toHaveLength(2);
      expect(result.refused[0]?.commands[1]).toMatch(/revert -m 1 [0-9a-f]{40}$/);
      expect(git(h.repo, "rev-parse", "main")).toBe(before);
      expect(brainLeftovers(h)).toBe("");
      const entry = (await proposalOf(h, id)).entries[0];
      expect(entry?.status).toBe("applied");
      expect(entry?.statusNote).toMatch(/^Not reverted: /);
    });
  });

  it("O16: a factory-scope lesson waits, goes to the learned folder, and reaches another product", async () => {
    const factoryLesson: FakeHandler = (req) =>
      req.taskId === "T-0001"
        ? writerReply([lessonEntry("T-0001#1", { scope: "factory" })])
        : writerReply();
    const h = await harness({
      config: learningConfig(),
      failures: true,
      handlers: {
        ...simpleHandlers((req, i) =>
          req.taskId === "T-0001"
            ? refusedPushBuilder(req, i)
            : buildStep(copyChange(req.taskId))(req, i),
        ),
        brainWriter: factoryLesson,
      },
    });
    const trackedBefore = treeOf(h.env.factoryBrainDir as string);
    const first = await startTask(h, "Change the welcome text");
    expect(first.record.state).toBe("done");
    const proposal = await proposalOf(h, first.id);
    expect(proposal.entries[0]).toMatchObject({
      layer: "factory",
      level: "approval",
      status: "pending_approval",
    });
    const mainBefore = git(h.repo, "rev-parse", "main");

    const applied = await h.orchestrator.applyBrain(h.env.tenantId, first.id, {
      decidedBy: OPERATOR,
    });
    expect(applied.status).toBe("applied");
    if (applied.status !== "applied") return;
    expect(applied.mergeSha).toBeUndefined();
    const path = applied.paths.E1 ?? "";
    expect(path).toMatch(/^brain\/lessons\/\d{4}-\d{2}-\d{2}-T-0001-do-not-push-from-a-task\.md$/);
    const learnedFile = join(h.home, "learned", ...path.split("/"));
    expect(existsSync(learnedFile)).toBe(true);
    const text = readFileSync(learnedFile, "utf8");
    expect(parseLesson(text, "factory", path)).toMatchObject({ status: "active" });
    expect(text).toContain("- Scope: factory");
    // No git change in the product and no change in the tracked factory brain.
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    expect(brainLeftovers(h)).toBe("");
    expect(treeOf(h.env.factoryBrainDir as string)).toEqual(trackedBefore);
    expect((await proposalOf(h, first.id)).entries[0]).toMatchObject({
      status: "applied",
      applied: { path, by: OPERATOR },
    });
    const decision = BrainDecisionSchema.parse(
      await readJson(h, first.id, "07-learning/decision.json"),
    );
    expect(decision).toMatchObject({ decision: "approved", role: "operator", entryIds: ["E1"] });
    expect(decision.headSha).toBeUndefined();

    // Another product: brain_search finds it, and its builder gets it as guidance.
    const otherRepo = makeProductRepo(join(h.base, "other"));
    const other = await h.projects.upsert({
      tenantId: h.env.tenantId,
      projectId: "other",
      location: otherRepo,
    });
    const entries = await new FileBrainReader().entries({
      factoryBrainDir: h.env.factoryBrainDir as string,
      factoryLearnedDir: join(h.home, "learned", "brain"),
      projectRoot: otherRepo,
    });
    const hits = searchEntries(entries, { query: "push task", layer: "factory" });
    expect(hits.results.map((r) => r.path)).toContain(path);
    const created = await h.orchestrator.createTask({ text: "Change the text", project: other });
    const record = await h.orchestrator.run(h.env.tenantId, created.task.id);
    expect(record.state).toBe("done");
    expect(systemOf(h, created.task.id, "builder")).toContain(
      `- factory | ${path} | ${LESSON_GUIDANCE.split(". ")[0]}.`,
    );

    // Revert moves it out of the learned folder; nothing is deleted.
    const reverted = await h.orchestrator.revertBrain(h.env.tenantId, first.id, {
      decidedBy: OPERATOR,
    });
    expect(reverted).toMatchObject({ status: "reverted", paths: { E1: path }, refused: [] });
    expect(existsSync(learnedFile)).toBe(false);
    expect(existsSync(join(h.home, "learned", "removed", ...path.slice(6).split("/")))).toBe(true);
    expect((await proposalOf(h, first.id)).entries[0]?.status).toBe("reverted");
    expect(treeOf(h.env.factoryBrainDir as string)).toEqual(trackedBefore);
  });
});
