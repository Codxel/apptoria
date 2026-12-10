import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { BrainEntryRow } from "@apptoria/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { kindCounts, renderBrainWaiting, waitingForTaskLine } from "../src/brain-command.js";
import { learningLines } from "../src/doctor.js";
import { groupFailures, renderDefectReport, renderGroup } from "../src/failures-command.js";
import { nextStepHints, noteSaysBrainWaiting } from "../src/hints.js";
import type { Io } from "../src/io.js";
import { run } from "../src/run.js";

/**
 * `apptoria brain`, `apptoria failures`, and the milestone 5 additions to `status`, `review`,
 * `task`, `doctor`, and `config`, in process with the fake engine (design section 11).
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SMOKE = join(ROOT, "examples", "fake-run", "learning");

const MACHINES = [
  "normalizer",
  "supervisor",
  "builder",
  "previewNote",
  "securityReviewer",
  "uxReviewer",
  "uiReviewer",
  "codeReviewer",
  "approver",
  "riskClassifier",
  "brainWriter",
];

const CONFIG = {
  machines: Object.fromEntries(
    MACHINES.map((m) => [m, { provider: "anthropic", model: "claude-opus-5-5", maxBudgetUsd: 1 }]),
  ),
  limits: {
    taskBudgetUsd: 10,
    maxConcurrentTasks: 3,
    maxCiAttempts: 3,
    maxApprovalRounds: 3,
    maxTaskDurationMinutes: 300,
    answerReminderDays: 7,
    answerBlockDays: 14,
  },
};

const PREFIX = "corepack pnpm apptoria";
const DECISION = "brain/decisions/0002-notes-are-stored-in-one-json-file.md";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** The lesson script of the smoke (task 3) for task `id`, plus a glossary term. */
function lessonScript(id: string): string {
  const script = JSON.parse(readFileSync(join(SMOKE, "task-3.json"), "utf8"));
  const lesson = script.brainWriter[0].entries[0];
  lesson.evidence = [{ kind: "failure", ref: `${id}#1` }];
  script.brainWriter[0].entries.push({
    kind: "glossary_term",
    scope: "project",
    title: "Welcome text",
    tags: [],
    context: "",
    statement: "The heading a returning user sees first.",
    consequences: "",
    appliesTo: ["all"],
    evidence: [{ kind: "request", ref: "task" }],
    supersedes: "",
  });
  return JSON.stringify(script);
}

describe("apptoria brain and apptoria failures (fake engine)", { timeout: 180_000 }, () => {
  let base: string;
  let repo: string;
  let home: string;
  let env: Record<string, string>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-brain-"));
    home = join(base, "home");
    repo = join(base, "learn-app");
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(CONFIG)};\n`);
    writeFileSync(join(base, "task-3.json"), lessonScript("T-0003"));
    env = {
      APPTORIA_HOME: home,
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      APPTORIA_FAKE_SCRIPT: join(SMOKE, "task-1.json"),
      APPTORIA_BRAIN_DIR: join(ROOT, "brain"),
      npm_lifecycle_event: "apptoria",
      COREPACK_ROOT: "/corepack",
    };
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  function io() {
    const out: string[] = [];
    const err: string[] = [];
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env,
      homeDir: base,
      factoryRoot: base,
      isTTY: false,
      cwd: base,
    };
    return { io: value, text: () => out.join("\n"), errText: () => err.join("\n") };
  }

  async function cli(args: string[]) {
    const c = io();
    const code = await run(args, c.io);
    return { code, out: c.text(), err: c.errText() };
  }

  it("task 1 settles a decision that waits; status, review, list, and show report it", async () => {
    expect((await cli(["new", "learn-app", "--dir", repo])).code).toBe(0);
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ name: "learn-app", private: true, scripts: { test: "node --test" } })}\n`,
    );
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=Op", "-c", "user.email=op@example.com", "commit", "-qm", "test");

    const created = await cli(["task", "add notes to the app", "--repo", repo, "--no-input"]);
    expect(created.out).toContain("T-0001 is awaiting_answers");
    const answers = join(base, "answers.json");
    expect((await cli(["answer", "T-0001", "--template", answers])).code).toBe(0);
    const answered = await cli(["answer", "T-0001", "--answers", answers, "--foreground"]);
    expect(answered.code).toBe(0);
    expect(answered.out).toContain(
      "T-0001 is done: Merged; 1 decision waits for your approval: apptoria brain show T-0001",
    );
    expect(answered.out).toContain(
      `Run: ${PREFIX} brain show T-0001  (the brain entries waiting for you)`,
    );

    const status = await cli(["status"]);
    expect(status.out).toContain("Brain entries waiting for you (1)");
    expect(status.out).toContain(
      `  T-0001  learn-app  1 decision  Run: ${PREFIX} brain show T-0001`,
    );
    const detail = await cli(["status", "T-0001"]);
    expect(detail.out).toContain(
      "Learning: proposed: Merged; 1 decision waits for your approval: apptoria brain show T-0001",
    );
    expect(detail.out).toContain(
      "  E1  decision  project  pending_approval  Notes are stored in one JSON file",
    );
    expect(detail.out).toContain(`Then: ${PREFIX} brain approve T-0001`);
    const review = await cli(["review", "T-0001"]);
    expect(review.out).toContain("Learning: Merged; 1 decision waits for your approval");

    const list = await cli(["brain", "list"]);
    expect(list.out).toContain("learn-app\n  T-0001\n    E1  decision  project  pending_approval");
    const json = JSON.parse((await cli(["brain", "list", "--json"])).out) as BrainEntryRow[];
    expect(json).toMatchObject([{ taskId: "T-0001", entryId: "E1", status: "pending_approval" }]);
    expect((await cli(["brain", "list", "--rebuild"])).out).toContain(
      "Rebuilt the brain entry index from the run folders: 1 entries.",
    );

    const show = await cli(["brain", "show", "T-0001"]);
    expect(show.code).toBe(0);
    expect(show.out).toContain("Level: approval: a decision binds every later task");
    expect(show.out).toContain(`File ${DECISION} (would be written):`);
    expect(show.out).toContain(
      '    - Question: "Where should notes be stored?" Answer (operator): "In one JSON file"',
    );
    expect(show.out).toContain(`Approve: ${PREFIX} brain approve T-0001`);
    expect((await cli(["brain", "show", "T-0001", "E7"])).err).toContain("T-0001 has no entry E7");
  });

  it("a new task of the product says what waits; reject needs comments; approve applies", async () => {
    const queued = await cli(["task", "add a search box", "--repo", repo, "--queue"]);
    expect(queued.out).toContain(
      `1 brain entry of learn-app waits for your approval; this task will not see it: ${PREFIX} brain list learn-app`,
    );
    expect((await cli(["cancel", "T-0002"])).code).toBe(0);

    const noComments = await cli(["brain", "reject", "T-0001"]);
    expect(noComments.code).toBe(1);
    expect(noComments.err).toContain("Missing the comments");
    expect((await cli(["brain", "reject", "T-0001", "E5", "--comments", "no"])).out).toContain(
      "Nothing of T-0001 waits for you; nothing was rejected.",
    );

    const approved = await cli(["brain", "approve", "T-0001"]);
    expect(approved.code, approved.err).toBe(0);
    expect(approved.out).toContain("Applied the brain entries of T-0001 to main of learn-app");
    expect(approved.out).toContain(`  E1  ${DECISION}`);
    expect(approved.out).toContain("Nothing was pushed.");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge project notes");
    expect(git(repo, "show", `main:${DECISION}`)).toContain("- Status: accepted");
    expect((await cli(["brain", "approve", "T-0001"])).out).toContain(
      "Nothing of T-0001 waits for your approval.",
    );
    expect((await cli(["status"])).out).not.toContain("Brain entries waiting for you");
    expect((await cli(["brain", "list"])).out).toBe("No brain entries wait for you.");
  });

  it("show reports a file edited since; revert refuses it with the git commands", async () => {
    const shown = await cli(["brain", "show", "T-0001"]);
    expect(shown.out).toMatch(/Applied: brain\/decisions\/0002-[a-z-]+\.md in [0-9a-f]{12} by /);
    expect(shown.out).toContain(`Undo: ${PREFIX} brain revert T-0001`);
    writeFileSync(join(repo, DECISION), "# 0002. Notes are stored in one JSON file\n\nEdited.\n");
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=Op", "-c", "user.email=op@example.com", "commit", "-qm", "edit");
    expect((await cli(["brain", "show", "T-0001"])).out).toContain(
      "The file changed on the default branch since it was applied",
    );
    const reverted = await cli(["brain", "revert", "T-0001"]);
    expect(reverted.code).toBe(2);
    expect(reverted.err).toContain(`E1 left as it is: ${DECISION}`);
    expect(reverted.err).toMatch(/ {4}git -C .+/);
  });

  it("a lesson held back by the product applies with brain apply; a term is rejected; revert undoes", async () => {
    // The product turns applying on its own off, so the lesson waits for `brain apply`.
    const settings = JSON.parse(git(repo, "show", "main:brain/factory.json"));
    settings.learning = { autoApply: false };
    writeFileSync(join(repo, "brain", "factory.json"), `${JSON.stringify(settings, null, 2)}\n`);
    git(repo, "add", "-A");
    git(repo, "-c", "user.name=Op", "-c", "user.email=op@example.com", "commit", "-qm", "off");

    env.APPTORIA_FAKE_SCRIPT = join(base, "task-3.json");
    const task = await cli(["task", "change the welcome text", "--repo", repo, "--foreground"]);
    expect(task.out).toContain(
      "T-0003 is done: Merged; 1 lesson and 1 glossary term wait for your approval: apptoria brain show T-0003",
    );
    const show = await cli(["brain", "show", "T-0003"]);
    expect(show.out).toContain("Status: pending_apply");
    expect(show.out).toContain("File brain/glossary.md (would be written):");
    expect(show.out).toContain(`Apply: ${PREFIX} brain apply T-0003`);

    const rejected = await cli(["brain", "reject", "T-0003", "E2", "--comments", "Not a term"]);
    expect(rejected.out).toBe("Rejected E2 of T-0003. Nothing was written to the brain.");
    const applied = await cli(["brain", "apply", "T-0003"]);
    expect(applied.code, applied.err).toBe(0);
    expect(applied.out).toMatch(/ {2}E1 {2}brain\/lessons\/\d{4}-\d{2}-\d{2}-T-0003-do-not-push/);
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge project notes");

    const all = await cli(["brain", "list", "learn-app", "--all"]);
    expect(all.out).toContain("E1  lesson  project  applied  Do not push from a task");
    expect(all.out).toContain("E2  glossary_term  project  rejected  Welcome text");

    const reverted = await cli(["brain", "revert", "T-0003"]);
    expect(reverted.code, reverted.err).toBe(0);
    expect(reverted.out).toContain("Nothing was pushed.");
    expect(git(repo, "log", "-1", "--format=%s", "main")).toBe("Merge withdrawn project notes");
    expect((await cli(["brain", "revert", "T-0003"])).out).toContain(
      "Nothing of T-0003 is applied; nothing was reverted.",
    );
  });

  it("learn refuses a task that is not done; promote prints and writes nothing", async () => {
    const learn = await cli(["brain", "learn", "T-0002"]);
    expect(learn.code).toBe(1);
    expect(learn.err).toContain("T-0002 is not done (state cancelled)");
    expect((await cli(["brain", "learn", "T-0003", "--add-budget", "0"])).err).toContain(
      "--add-budget must be a positive number",
    );

    const learned = join(home, "learned", "brain", "lessons");
    mkdirSync(learned, { recursive: true });
    writeFileSync(join(learned, "2026-12-07-T-0009-use-npm.md"), "# Use npm\n\n- Status: active\n");
    const promote = await cli(["brain", "promote", "brain/lessons/2026-12-07-T-0009-use-npm.md"]);
    expect(promote.code).toBe(0);
    expect(promote.out).toContain("  # Use npm");
    expect(promote.out).toContain("switch -c brain/promote-2026-12-07-T-0009-use-npm");
    expect(promote.out).toContain("Nothing was written.");
    expect(existsSync(join(base, "brain"))).toBe(false);
    expect((await cli(["brain", "promote", "brain/decisions/0001-x.md"])).code).toBe(1);
    expect((await cli(["brain", "nope"])).err).toContain("Usage: apptoria brain list");
  });

  it("failures lists by class, as JSON, and writes the defect report", async () => {
    const defects = await cli(["failures"]);
    expect(defects.code).toBe(0);
    expect(defects.out).toContain("No defects.");
    // Milestone 8 item 34: the factory defect count and cost come first.
    expect(defects.out.split("\n")[0]).toBe("Factory defects: 0 records, $0.00");
    expect(defects.out).toMatch(/Records by class: guidance [1-9]\d*, defect 0, environment \d+/);
    const all = await cli(["failures", "--class", "all", "--project", "learn-app"]);
    expect(all.out).toMatch(/[0-9a-f]{16} {2}guidance G1 {2}1 record in 1 task {2}step build/);
    expect(all.out).toContain("  Denied tools: Bash x2 (B6)");
    const json = JSON.parse((await cli(["failures", "--class", "guidance", "--json"])).out);
    expect(json.groups[0]).toMatchObject({ class: "guidance", tasks: ["T-0003"] });
    expect((await cli(["failures", "--rebuild"])).out).toMatch(
      /Rebuilt the failure index from the run folders: \d+ records\./,
    );
    const report = await cli(["failures", "--report"]);
    const path = /Report written: (.+)$/m.exec(report.out)?.[1] as string;
    expect(path).toContain(join(home, "reports", "defects-"));
    expect(readFileSync(path, "utf8")).toContain("No defects were recorded.");
    expect((await cli(["failures", "--class", "bad"])).code).toBe(1);
    expect((await cli(["failures", "--since", "yesterday"])).code).toBe(1);
  });

  it("doctor and config show the learning switches, the stack profiles, and the learned folder", async () => {
    const doctor = await cli(["doctor"]);
    expect(doctor.out).toContain("Learning: on");
    expect(doctor.out).toContain("Brain changes applied automatically: lessons and glossary terms");
    expect(doctor.out).toContain("Stack profiles: web");
    expect(doctor.out).toContain(`Learned brain: ${join(home, "learned", "brain")}, 1 entry`);
    const config = await cli(["config"]);
    expect(config.out).toContain('learning: {"enabled":true,"autoApply":true');
    expect(config.out).toContain("brain writer: anthropic/claude-opus-5-5, max $1 per run");
    const help = await cli(["help"]);
    expect(help.out).toContain("  brain list [<project>]");
    expect(help.out).toContain("  failures ");
    expect(help.out).toContain("APPTORIA_LEARNING");
  });
});

describe("pure parts of the milestone 5 CLI", () => {
  const row = (taskId: string, kind: BrainEntryRow["kind"], entryId = "E1"): BrainEntryRow => ({
    tenantId: "local",
    taskId,
    entryId,
    projectId: "app",
    layer: "project",
    kind,
    level: "approval",
    status: "pending_approval",
    title: "x",
    updatedAt: "2026-12-07T00:00:00.000Z",
  });

  it("counts kinds and renders the waiting block and the task line", () => {
    expect(kindCounts(["lesson", "decision", "lesson", "glossary_term"])).toBe(
      "1 decision, 2 lessons, 1 glossary term",
    );
    expect(renderBrainWaiting([], "apptoria")).toEqual([]);
    expect(
      renderBrainWaiting([row("T-0001", "decision"), row("T-0001", "lesson", "E2")], "apptoria"),
    ).toEqual([
      "",
      "Brain entries waiting for you (1)",
      "  T-0001  app  1 decision, 1 lesson  Run: apptoria brain show T-0001",
    ]);
    expect(waitingForTaskLine([row("T-0001", "decision")], "other", "apptoria")).toBeUndefined();
    expect(
      waitingForTaskLine([row("T-0001", "decision"), row("T-0002", "lesson")], "app", "f"),
    ).toBe(
      "2 brain entries of app wait for your approval; this task will not see them: f brain list app",
    );
  });

  it("hints for a done task follow the note or the proposal", () => {
    const record = {
      task: { id: "T-0001" },
      state: "done",
      note: "Merged; 1 decision waits for your approval: apptoria brain show T-0001",
    } as Parameters<typeof nextStepHints>[0];
    expect(noteSaysBrainWaiting(record.note)).toBe(true);
    expect(noteSaysBrainWaiting("Merged; nothing to record")).toBe(false);
    expect(nextStepHints(record, "f")[0]).toBe(
      "Run: f brain show T-0001  (the brain entries waiting for you)",
    );
    expect(nextStepHints(record, "f", undefined, false)).toEqual([]);
  });

  it("learning lines name the switch that turned learning or applying off", () => {
    const env = { learningOff: false, autoMergeOff: false };
    expect(learningLines(env)[0]).toBe("Learning: on");
    expect(learningLines({ ...env, learningOff: true })).toEqual([
      "Learning: off in this session (APPTORIA_LEARNING)",
      "Brain changes applied automatically: none (learning is off); every entry waits for brain approve",
    ]);
    expect(learningLines({ ...env, autoMergeOff: true })[1]).toContain(
      "automatic merge is off in this session (APPTORIA_AUTO_MERGE)",
    );
  });

  it("groups failure records and renders the report", () => {
    const record = (id: string, taskId: string, at: string) => ({
      schemaVersion: 1 as const,
      id,
      taskId,
      tenantId: "local",
      projectId: "app",
      at,
      kind: "step_failed" as const,
      step: "build",
      machine: "builder" as const,
      cause: "tool_refused" as const,
      denied: [{ tool: "StructuredOutput", ruleId: "engine_permission", count: 1 }],
      summary: "The structured answer tool was refused.",
      signature: "abcd",
      class: "defect" as const,
      classRule: "D1",
    });
    const groups = groupFailures([
      record("T-0002#1", "T-0002", "2026-12-02T00:00:00.000Z"),
      record("T-0001#1", "T-0001", "2026-12-01T00:00:00.000Z"),
    ]);
    expect(groups).toMatchObject([
      {
        signature: "abcd",
        count: 2,
        tasks: ["T-0001", "T-0002"],
        denied: [{ tool: "StructuredOutput", ruleId: "engine_permission", count: 2 }],
        firstAt: "2026-12-01T00:00:00.000Z",
      },
    ]);
    const text = renderDefectReport(groups, "2026-12-07");
    expect(text).toContain("## abcd");
    expect(text).toContain("- Rule: D1");
    expect(text).toContain("- Denied tools: StructuredOutput x2 (rule engine_permission)");
    // Milestone 8 item 34: grouped by class, factory defects first, with their cost.
    const mixed = groupFailures([
      record("T-0003#1", "T-0003", "2026-12-03T00:00:00.000Z"),
      {
        ...record("T-0003#2", "T-0003", "2026-12-03T00:00:00.000Z"),
        signature: "fdef",
        class: "factory_defect" as const,
        classRule: "F1",
        code: "budget_cut",
        costUsd: 1.25,
      },
    ]);
    expect(mixed.map((g) => [g.signature, g.class, g.costUsd])).toEqual([
      ["fdef", "factory_defect", 1.25],
      ["abcd", "defect", 0],
    ]);
    expect(renderGroup(mixed[0] as (typeof mixed)[number])).toContain("  Cost: $1.25");
  });
});
