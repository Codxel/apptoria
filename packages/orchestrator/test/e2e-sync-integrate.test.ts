import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type AgentRunRequest,
  MergeDecisionSchema,
  ReviewBundleSchema,
  RunStateSchema,
  type SyncRecord,
  SyncRecordSchema,
  VerdictSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler, FakeHandlers } from "../../adapters/src/index.js";
import {
  autoMergeConfig,
  builderOutput,
  commitAll,
  git,
  type Harness,
  makeHarness,
  readJson,
  ref,
  reviewerReply,
  riskReply,
  testConfig,
  writeIn,
} from "./helpers.js";
import {
  addDependency,
  appendLine,
  create,
  DEPS_REPO_FILES,
  drive,
  fileAt,
  runEvents,
  type TaskScript,
  TURN_REPO_FILES,
  transitions,
  turnHandlers,
} from "./turn-helpers.js";

/**
 * Milestone 7 WP5: integration by the builder, the scoped review, and the Operator's approval
 * carried over a sync (TO9 sync part, TO17 to TO20, TO23).
 */

const OPERATOR = "operator";
const LINES = "1\n2\n3\n4\n5\n6\n7\n8\n";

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

function requests(h: Harness, machine: string, id = "T-0001") {
  return h.runner.requests.filter((r) => r.machine === machine && r.taskId === id);
}

/** Writes `text` to `rel` in the builder's worktree. */
function write(req: AgentRunRequest, rel: string, text: string): void {
  writeFileSync(join(req.cwd, ...rel.split("/")), text);
}

/** The text of a worktree file with LF line endings (git may check out CRLF on Windows). */
function read(req: AgentRunRequest, rel: string): string {
  return readFileSync(join(req.cwd, ...rel.split("/")), "utf8").replace(/\r\n/g, "\n");
}

/** A builder that runs `steps[i]` on its i-th call (the last repeats). */
function steps(...list: FakeHandler[]): FakeHandler {
  return (req, i) => (list[Math.min(i, list.length - 1)] as FakeHandler)(req, i);
}

const done: FakeHandler = async () => ({ structuredOutput: builderOutput });

/** The first build of the task: line 8 of `src/a.txt` and two new files. */
const firstBuild: FakeHandler = async (req) => {
  write(req, "src/a.txt", LINES.replace("8\n", "8 mine\n"));
  writeIn(req.cwd, "src/c.txt", "c\n");
  writeIn(req.cwd, "docs/notes.md", "# Notes\n");
  commitAll(req, `feat(${req.taskId}): change a, add c and notes`);
  return { structuredOutput: builderOutput };
};

describe("integration by the builder and the carried approval (milestone 7 WP5)", {
  timeout: 300_000,
}, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });

  /** A harness whose code reviewer runs `move` once (after the first review). */
  async function harness(
    scripts: Record<string, TaskScript>,
    move: (h: Harness) => void,
    options: Partial<Parameters<typeof makeHarness>[0]> & { extra?: FakeHandlers } = {},
  ): Promise<Harness> {
    let moved = false;
    const { extra, ...rest } = options;
    const h: Harness = await makeHarness({
      config: autoMergeConfig(),
      repoFiles: { ...TURN_REPO_FILES, "src/a.txt": LINES },
      claims: true,
      handlers: {
        ...turnHandlers(scripts),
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

  it("TO19: common files merged cleanly: the builder checks them, then a review scoped to them", async () => {
    const h = await harness(
      {
        "T-0001": {
          files: ["src/a.txt", "src/c.txt", "docs/notes.md"],
          builder: steps(firstBuild, done),
        },
      },
      (hh) => commitOnMain(hh, "src/a.txt", LINES.replace("1\n", "1 theirs\n")),
    );
    const id = await create(h);
    expect((await drive(h, id)).state).toBe("done");

    const record = await syncRecord(h, id, 2);
    expect(record).toMatchObject({
      kind: "integrate",
      integrateReason: "common_files",
      status: "integrated",
      builder: true,
      common: ["src/a.txt"],
      conflicts: [],
    });
    expect(VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-2.json")).decidedBy).toBe(
      "factory",
    );
    // The builder got the sync item: the merge is committed, the common file, their change.
    const builds = requests(h, "builder");
    expect(builds).toHaveLength(2);
    const prompt = builds[1]?.prompt ?? "";
    expect(prompt).toContain(`Integrate the default branch into the change of task ${id}`);
    expect(prompt).toContain("Files both sides changed:\n- src/a.txt");
    expect(prompt).toMatch(/^\+1 theirs$/m);
    expect(builds[1]?.systemPrompt).toMatchObject({ kind: "coding_agent" });
    const append = (builds[1]?.systemPrompt as { append?: string } | undefined)?.append ?? "";
    expect(append).toContain("The merge is already committed.");
    expect(append).toContain("The factory started the merge in this worktree");
    expect(append).not.toContain("Never push, merge, rebase");

    // Review round 3 is scoped to the file that changed since the reviewed head.
    const bundle = ReviewBundleSchema.parse(await readJson(h, id, "04-review/round-3/input.json"));
    expect(bundle.files.map((f) => f.path)).toEqual(["src/a.txt"]);
    expect(bundle.scope).toMatchObject({
      kind: "since_reviewed",
      reviewedRound: 1,
      reviewedHeadSha: record.reviewedHeadSha,
      defaultSha: record.defaultSha,
      unchangedFiles: 2,
    });
    const diff = (await h.runLog.readText(ref(h, id), "04-review/round-3/diff.patch")) ?? "";
    expect(diff).toContain("src/a.txt");
    expect(diff).not.toContain("src/c.txt");
    // Milestone 8 item 17: src/a.txt is in the code reviewer's scope, not the security one's.
    expect(requests(h, "codeReviewer")).toHaveLength(2);
    expect(requests(h, "codeReviewer")[1]?.prompt).toContain(
      "This change was approved at review round 1.",
    );
    expect(requests(h, "securityReviewer")).toHaveLength(1);
    const security3 = await readJson(h, id, "04-review/round-3/security/review.json");
    expect(security3).toMatchObject({ status: "carried_forward", carriedFromRound: 1 });
    expect(requests(h, "uxReviewer")).toHaveLength(0);
    expect(requests(h, "uiReviewer")).toHaveLength(0);
    expect(fileAt(h.repo, "main", "src/a.txt", git)).toBe(
      LINES.replace("1\n", "1 theirs\n").replace("8\n", "8 mine").trimEnd(),
    );
    const failures = ((await h.runLog.readText(ref(h, id), "failures.jsonl")) ?? "")
      .split("\n")
      .filter((l) => l.includes('"sync_integrate"'));
    expect(failures).toHaveLength(1);
  });

  describe("TO20: a real conflict", () => {
    const conflicting = (...builders: FakeHandler[]) =>
      ({
        "T-0001": { files: ["src/a.txt"], builder: steps(appendLineAt8("mine"), ...builders) },
      }) satisfies Record<string, TaskScript>;
    const moveConflict = (h: Harness) =>
      commitOnMain(h, "src/a.txt", LINES.replace("8\n", "8 theirs\n"));
    const resolve: FakeHandler = async (req) => {
      write(req, "src/a.txt", LINES.replace("8\n", "8 mine and theirs\n"));
      commitAll(req, `fix(${req.taskId}): resolve the sync conflict`);
      return { structuredOutput: builderOutput };
    };

    it("the merge stays in progress; a builder that resolves and commits makes a two-parent commit", async () => {
      let inProgress = false;
      const h = await harness(
        conflicting(async (req, i) => {
          inProgress = git(req.cwd, "status").includes("You have unmerged paths");
          expect(read(req, "src/a.txt")).toMatch(/^<<<<<<< /m);
          return resolve(req, i);
        }),
        moveConflict,
      );
      const id = await create(h);
      expect((await drive(h, id)).state).toBe("done");
      expect(inProgress).toBe(true);
      const record = await syncRecord(h, id, 2);
      expect(record).toMatchObject({
        kind: "integrate",
        integrateReason: "merge_conflict",
        conflicts: ["src/a.txt"],
        builder: true,
      });
      expect(record.syncedHeadSha).toBeUndefined();
      const prompt = requests(h, "builder")[1];
      expect((prompt?.systemPrompt as { append?: string } | undefined)?.append).toContain(
        "A merge is in progress in this worktree.",
      );
      expect(prompt?.prompt).toContain("Files with conflicts:\n- src/a.txt");
      const merged = git(h.repo, "rev-parse", "main^2");
      expect(git(h.repo, "rev-list", "--parents", "-n", "1", merged).split(" ")).toHaveLength(3);
      expect(fileAt(h.repo, "main", "src/a.txt", git)).toContain("8 mine and theirs");
    });

    it("a builder that leaves a conflict marker fails the commit check with the sentence", async () => {
      const marker: FakeHandler = async (req) => {
        commitAll(req, `fix(${req.taskId}): commit with the marker`);
        return { structuredOutput: builderOutput };
      };
      const h = await harness(conflicting(marker, resolve), moveConflict);
      const id = await create(h);
      expect((await drive(h, id)).state).toBe("done");
      const ci = (await readJson(h, id, "03-verify/R2-a1/ci-report.json")) as {
        passed: boolean;
        checks: { name: string; reason?: string }[];
      };
      expect(ci.passed).toBe(false);
      expect(ci.checks.find((c) => c.name === "commit")?.reason).toContain(
        "Conflict markers remain at the start of a line in: src/a.txt.",
      );
      expect(await readJson(h, id, "03-verify/R2-a2/ci-report.json")).toMatchObject({
        passed: true,
      });
    });

    it("a builder that runs git reset gets the merge again on the next attempt", async () => {
      let again = false;
      const reset: FakeHandler = async (req) => {
        execFileSync("git", ["reset", "--hard", "-q", "HEAD"], {
          cwd: req.cwd,
          env: { ...process.env, ...req.env },
        });
        return { structuredOutput: builderOutput };
      };
      const h = await harness(
        conflicting(reset, async (req, i) => {
          again = read(req, "src/a.txt").includes("<<<<<<< ");
          return resolve(req, i);
        }),
        moveConflict,
      );
      const id = await create(h);
      expect((await drive(h, id)).state).toBe("done");
      const ci = (await readJson(h, id, "03-verify/R2-a1/ci-report.json")) as {
        checks: { name: string; reason?: string }[];
      };
      expect(ci.checks.find((c) => c.name === "commit")?.reason).toContain("the merge was lost");
      expect(again).toBe(true);
      expect(
        (await runEvents(h, id)).some((e) =>
          e.note?.startsWith("Sync 1: the merge in progress was lost; started it again"),
        ),
      ).toBe(true);
    });
  });

  it("TO17: a clean sync with failing tests: the builder gets the sync item and the failed check, then a scoped review", async () => {
    const fix: FakeHandler = async (req) => {
      write(req, "src/a.txt", read(req, "src/a.txt").replace("8 mine", "8 ours"));
      commitAll(req, `fix(${req.taskId}): pass the new check`);
      return { structuredOutput: builderOutput };
    };
    const h = await harness(
      { "T-0001": { files: ["src/a.txt"], builder: steps(appendLineAt8("mine"), fix) } },
      (hh) =>
        commitOnMain(
          hh,
          "test/check.test.mjs",
          'import test from "node:test";\nimport assert from "node:assert";\nimport { readFileSync } from "node:fs";\ntest("no mine", () => assert.ok(!readFileSync("src/a.txt", "utf8").includes("mine")));\n',
        ),
    );
    const id = await create(h);
    expect((await drive(h, id)).state).toBe("done");
    const record = await syncRecord(h, id, 2);
    expect(record).toMatchObject({
      kind: "clean",
      builder: true,
      integrateReason: "tests_failed",
      status: "integrated",
    });
    expect(await readJson(h, id, "02-build/R2-a1/build-report.json")).toMatchObject({
      summary: expect.stringContaining("Synced by the factory"),
    });
    expect(await readJson(h, id, "03-verify/R2-a1/ci-report.json")).toMatchObject({
      passed: false,
    });
    const prompt = requests(h, "builder")[1]?.prompt ?? "";
    expect(prompt).toContain('"reason": "tests_failed"');
    expect(prompt).toContain("<ci_failure>");
    const bundle = ReviewBundleSchema.parse(await readJson(h, id, "04-review/round-3/input.json"));
    expect(bundle.scope?.reviewedRound).toBe(1);
    expect(bundle.files.map((f) => f.path)).toEqual(["src/a.txt"]);
    // Milestone 8 item 17: only the code reviewer's scope changed.
    expect(requests(h, "securityReviewer")).toHaveLength(1);
    expect(requests(h, "codeReviewer")).toHaveLength(2);
  });

  it("TO18: both sides add a dependency with different versions: the builder gets the refusal, then a scoped review", async () => {
    let refusalSeen = false;
    const resolveDeps: FakeHandler = async (req) => {
      refusalSeen = req.prompt.includes(
        "package.json: both sides added the dependency left with different versions: file:./vendor/left here, file:vendor/left on the default branch",
      );
      // Take the default branch's version, add what the change needs now, regenerate the
      // lockfile, and conclude the merge.
      execFileSync("git", ["checkout", "--theirs", "package.json"], { cwd: req.cwd });
      addDependency(req.cwd, "right");
      commitAll(req, `fix(${req.taskId}): settle package.json after the sync`);
      return { structuredOutput: builderOutput };
    };
    const h: Harness = await makeHarness({
      config: autoMergeConfig(),
      repoFiles: DEPS_REPO_FILES,
      claims: true,
      handlers: {
        ...turnHandlers({
          "T-0001": {
            files: ["package.json", "src/a.txt"],
            builder: steps(async (req) => {
              addDependency(req.cwd, "left");
              write(req, "src/a.txt", "uses left\n");
              commitAll(req, `feat(${req.taskId}): add left`);
              return { structuredOutput: builderOutput };
            }, resolveDeps),
          },
        }),
        codeReviewer: () => {
          if (!git(h.repo, "log", "--format=%s", "main").includes("chore: add left")) {
            const pkg = JSON.parse(readFileSync(join(h.repo, "package.json"), "utf8"));
            pkg.dependencies = { left: "file:vendor/left" };
            writeFileSync(join(h.repo, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);
            execFileSync(process.execPath, ["tools/lock.js"], { cwd: h.repo, stdio: "pipe" });
            git(h.repo, "add", "-A");
            git(h.repo, "commit", "-m", "chore: add left");
          }
          return reviewerReply();
        },
      },
    });
    harnesses.push(h);
    const id = await create(h);
    // Rule M3: the integrated change adds a dependency, so it waits for the Operator.
    expect((await drive(h, id)).state).toBe("human_review");
    expect(refusalSeen).toBe(true);
    const record = await syncRecord(h, id, 2);
    expect(record).toMatchObject({
      kind: "integrate",
      integrateReason: "combine_refused",
      builder: true,
      status: "integrated",
    });
    expect(record.shared).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "package.json", rule: "package_json", result: "refused" }),
      ]),
    );
    const bundle = ReviewBundleSchema.parse(await readJson(h, id, "04-review/round-3/input.json"));
    expect(bundle.scope).toBeDefined();
    expect(bundle.files.map((f) => f.path)).toContain("package.json");
    expect(bundle.files.map((f) => f.path)).not.toContain("src/a.txt");
  });

  it("TO9 (sync part): a skipped turn collides at merge time and the second to merge integrates with the builder", async () => {
    const t1Line: FakeHandler = async (req) => {
      write(req, "src/a.txt", read(req, "src/a.txt").replace("1\n", "1 first\n"));
      commitAll(req, `feat(${req.taskId}): first`);
      return { structuredOutput: builderOutput };
    };
    const t2Line: FakeHandler = async (req) => {
      write(req, "src/a.txt", read(req, "src/a.txt").replace("8\n", "8 second\n"));
      commitAll(req, `feat(${req.taskId}): second`);
      return { structuredOutput: builderOutput };
    };
    const h = await harness(
      {
        "T-0001": { files: ["src/a.txt"], builder: t1Line },
        "T-0002": { files: ["src/a.txt"], builder: steps(t2Line, done) },
      },
      () => undefined,
    );
    const [t1, t2] = [await create(h), await create(h)];
    expect((await drive(h, t1, "building")).state).toBe("building");
    expect((await drive(h, t2)).state).toBe("awaiting_turn");
    await h.orchestrator.skipTurn(h.env.tenantId, t2, "ana");
    // T2 builds and waits before the risk step; T1 builds and merges first.
    expect((await drive(h, t2, "risk")).state).toBe("risk");
    expect((await drive(h, t1)).state).toBe("done");
    expect((await drive(h, t2)).state).toBe("done");
    const record = await syncRecord(h, t2, 2);
    expect(record).toMatchObject({
      kind: "integrate",
      integrateReason: "common_files",
      common: ["src/a.txt"],
      builder: true,
      status: "integrated",
    });
    const bundle = ReviewBundleSchema.parse(await readJson(h, t2, "04-review/round-3/input.json"));
    expect(bundle.scope?.reviewedRound).toBe(1);
    expect(requests(h, "builder", t2)).toHaveLength(2);
    const tip = fileAt(h.repo, "main", "src/a.txt", git);
    expect(tip).toContain("1 first");
    expect(tip).toContain("8 second");
  });

  describe("TO23: the Operator's approval and a moved default branch", () => {
    /** Medium risk by the classifier; `second` is its answer for the synced head. */
    async function medium(
      second: "low" | "medium" | "high",
      builder: FakeHandler = appendLine("src/a.txt", "mine"),
      moved = "src/b.txt",
    ) {
      let calls = 0;
      const h: Harness = await makeHarness({
        config: testConfig(),
        repoFiles: TURN_REPO_FILES,
        claims: true,
        handlers: {
          ...turnHandlers({ "T-0001": { files: ["src/a.txt"], builder } }),
          riskClassifier: () => {
            calls += 1;
            return riskReply(calls === 1 ? "medium" : second);
          },
        },
      });
      harnesses.push(h);
      const id = await create(h);
      expect((await drive(h, id)).state).toBe("human_review");
      const reviewed = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.json"));
      if (moved === "test/check.test.mjs") {
        commitOnMain(
          h,
          moved,
          'import test from "node:test";\nimport assert from "node:assert";\nimport { readFileSync } from "node:fs";\ntest("no mine", () => assert.ok(!readFileSync("src/a.txt", "utf8").includes("mine")));\n',
        );
      } else {
        commitOnMain(h, moved, "b\ntheirs\n");
      }
      const approved = await h.orchestrator.approveChange(h.env.tenantId, id, {
        decidedBy: OPERATOR,
        comments: "Fine.",
      });
      expect(approved.status).toBe("syncing");
      if (approved.status !== "syncing") throw new Error("not syncing");
      expect(approved).toMatchObject({ behindBy: 1, defaultBranch: "main", mergedTasks: [] });
      expect(approved.record.state).toBe("risk");
      expect((await runState(h, id)).pendingApproval).toMatchObject({
        decidedBy: OPERATOR,
        comments: "Fine.",
        reviewedHeadSha: reviewed.headSha,
        risk: "medium",
      });
      return { h, id, reviewed };
    }

    it("the sync runs and the change merges under the approval, naming both heads", async () => {
      const { h, id, reviewed } = await medium("medium");
      expect((await drive(h, id)).state).toBe("done");
      const record = await syncRecord(h, id, 2);
      expect(record).toMatchObject({ trigger: "approve", builder: false, status: "verified" });
      const decision = MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"));
      expect(decision).toMatchObject({
        decision: "approved",
        decidedBy: OPERATOR,
        role: "operator",
        headSha: record.syncedHeadSha,
        carriedFromHeadSha: reviewed.headSha,
        comments: "Fine.",
        risk: { final: "medium" },
      });
      expect(git(h.repo, "rev-parse", "main^2")).toBe(record.syncedHeadSha);
      expect((await runState(h, id)).pendingApproval).toBeUndefined();
      expect(
        (await h.store.events(h.env.tenantId, id))
          .filter((e) => e.from === "risk" && e.to === "human_review")
          .at(-1)?.note,
      ).toBe(`Approved by ${OPERATOR}; carried over the sync`);
      expect(requests(h, "securityReviewer")).toHaveLength(1);
    });

    it("a risk that rises to high after the sync ends at human_review with the note and no merge", async () => {
      const { h, id } = await medium("high");
      const record = await drive(h, id);
      expect(record.state).toBe("human_review");
      expect(record.note).toBe(
        `The risk rose from medium to high after the sync. Your approval was for the change before it. Review: apptoria review ${id}`,
      );
      expect((await runState(h, id)).pendingApproval).toBeUndefined();
      expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe("chore: edit src/b.txt");
      expect(await readJson(h, id, "06-risk/decision.json")).toBeUndefined();
    });

    it("a sync that needs the builder drops the approval", async () => {
      const fix: FakeHandler = async (req) => {
        write(req, "src/a.txt", read(req, "src/a.txt").replace("mine", "ours"));
        commitAll(req, `fix(${req.taskId}): pass the new check`);
        return { structuredOutput: builderOutput };
      };
      const { h, id } = await medium(
        "medium",
        steps(appendLine("src/a.txt", "mine"), fix),
        "test/check.test.mjs",
      );
      const record = await drive(h, id);
      expect(record.state).toBe("human_review");
      expect((await runState(h, id)).pendingApproval).toBeUndefined();
      expect(
        h.notifier.notices.some((n) =>
          n.message.startsWith(
            `Your approval of ${id} was for the change before it was integrated.`,
          ),
        ),
      ).toBe(true);
      expect((await syncRecord(h, id, 2)).builder).toBe(true);
      expect(await readJson(h, id, "06-risk/decision.json")).toBeUndefined();
      expect(await transitions(h, id)).toContain("verifying->reviewing");
    });
  });
});

/** A builder step that changes line 8 of `src/a.txt` and commits. */
function appendLineAt8(word: string): FakeHandler {
  return async (req) => {
    write(req, "src/a.txt", LINES.replace("8\n", `8 ${word}\n`));
    commitAll(req, `feat(${req.taskId}): line 8 ${word}`);
    return { structuredOutput: builderOutput };
  };
}
