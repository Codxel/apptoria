import { join } from "node:path";
import { CiReportSchema, RunStateSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { GitRemotePublisher } from "../../adapters/src/index.js";
import {
  builderOutput,
  buildStep,
  commitAll,
  git,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  simpleHandlers,
  startTask,
  testConfig,
  writeIn,
} from "./helpers.js";

/**
 * Milestone 8 package 4 with the fake engine: no factory traces in the product. Commit messages
 * are cleaned and signed by the neutral author (items 24 and 25), a task id in an added line goes
 * back to the builder as a fix instruction without a reviewer round (item 26), and a delivery of
 * the result holds no task id (item 27).
 */

const OPERATOR = "operator";
const AUTHOR = { name: "Shop Team", email: "shop@example.com" };
const TRAILERS = [
  "",
  "Adds the helper and its test.",
  "",
  "Co-Authored-By: A Tool <noreply@example.com>",
  "Claude-Session: https://example.com/session/1",
].join("\n");

async function runState(h: Harness, id: string) {
  return RunStateSchema.parse(await readJson(h, id, "run.json"));
}

async function events(h: Harness, id: string) {
  return (await h.runLog.readText({ tenantId: h.env.tenantId, taskId: id }, "events.jsonl")) ?? "";
}

describe("no factory traces in the product (milestone 8 package 4)", { timeout: 180_000 }, () => {
  let h: Harness | undefined;

  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("cleans a commit with a trailer and a task id and signs it with the configured author", async () => {
    const trees: string[] = [];
    const builder = buildStep(passingFiles(1), {
      commit: `feat(T-0001): add part one\n${TRAILERS}`,
    });
    h = await makeHarness({
      handlers: simpleHandlers(async (req, i) => {
        const out = await builder(req, i);
        trees.push(git(req.cwd, "rev-parse", "HEAD^{tree}"));
        // The builder ran with the neutral author, never a factory identity.
        expect(req.env?.GIT_AUTHOR_NAME).toBe(AUTHOR.name);
        expect(req.env?.GIT_COMMITTER_EMAIL).toBe(AUTHOR.email);
        return out;
      }),
      config: { ...testConfig(), product: { commitAuthor: AUTHOR } },
    });
    const harness = h;
    const { id, record } = await startTask(harness, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    const ws = (await runState(harness, id)).workspace;
    if (!ws) throw new Error("no workspace");

    const own = git(harness.repo, "log", "--format=%H", `${ws.baseSha}..${ws.branch}`).split("\n");
    expect(own).toHaveLength(1);
    const head = own[0] as string;
    expect(git(harness.repo, "log", "-1", "--format=%B", head)).toBe(
      "feat: add part one\n\nAdds the helper and its test.",
    );
    expect(git(harness.repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>", head)).toBe(
      "Shop Team <shop@example.com>|Shop Team <shop@example.com>",
    );
    // The same content: only the message and the people changed.
    expect(git(harness.repo, "rev-parse", `${head}^{tree}`)).toBe(trees[0]);
    expect(git(harness.repo, "rev-parse", `${head}^`)).toBe(ws.baseSha);
    const cleaned = (await events(harness, id))
      .split("\n")
      .filter((l) => l.includes('"commit.cleaned"'))
      .map((l) => JSON.parse(l) as { data?: { count?: number } });
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0]?.data?.count).toBe(1);
    // The verified head is the cleaned one.
    const ci = CiReportSchema.parse(await readJson(harness, id, "03-verify/I1-a1/ci-report.json"));
    expect(ci.headSha).toBe(head);
    expect(ci.passed).toBe(true);

    const merged = await harness.orchestrator.approveChange(harness.env.tenantId, id, {
      decidedBy: OPERATOR,
    });
    expect(merged.status).toBe("merged");
    expect(git(harness.repo, "log", "-1", "--format=%B", "main")).toBe(
      "Merge: Add a greeting helper",
    );
    expect(git(harness.repo, "log", "-1", "--format=%an <%ae>|%cn <%ce>", "main")).toBe(
      "Shop Team <shop@example.com>|Shop Team <shop@example.com>",
    );
    const history = git(harness.repo, "log", "--format=%B", "main");
    expect(history).not.toMatch(/T-\d{3,}|Co-Authored-By|Claude-Session/i);
    // The factory wrote no git config in the product repo.
    expect(git(harness.repo, "config", "--local", "--get", "user.email")).toBe("test@example.com");
  });

  it("sends a task id in a test name back to the builder, and the delivery holds none", async () => {
    const traced = {
      "src/greet.mjs": 'export const greet = (name) => ["Hello", name].join(", ");\n',
      "test/greet.test.mjs":
        'import test from "node:test";\nimport assert from "node:assert";\nimport { greet } from "../src/greet.mjs";\ntest("T-0001 greets by name", () => assert.strictEqual(greet("Ana"), "Hello, Ana"));\n',
      "PREVIEW.md": "# Preview\n\nSample data made for T-0001.\n",
    };
    const fixed = {
      "test/greet.test.mjs":
        'import test from "node:test";\nimport assert from "node:assert";\nimport { greet } from "../src/greet.mjs";\ntest("greets by name", () => assert.strictEqual(greet("Ana"), "Hello, Ana"));\n',
      "PREVIEW.md": "# Preview\n\nSample data: one user, Ana.\n",
    };
    const prompts: string[] = [];
    h = await makeHarness({
      handlers: simpleHandlers(async (req) => {
        prompts.push(req.prompt);
        const files = prompts.length === 1 ? traced : fixed;
        for (const [rel, text] of Object.entries(files)) writeIn(req.cwd, rel, text);
        commitAll(req, `test(${req.taskId}): greet`);
        return { structuredOutput: builderOutput };
      }),
    });
    const harness = h;
    const { id, record } = await startTask(harness, "Add a greeting helper");
    expect(record.state).toBe("human_review");

    // Attempt 1 fails only the trace check, with a precise list.
    const first = CiReportSchema.parse(
      await readJson(harness, id, "03-verify/I1-a1/ci-report.json"),
    );
    expect(first.passed).toBe(false);
    const failed = first.checks.filter((c) => c.status === "failed");
    expect(failed.map((c) => c.name)).toEqual(["traces"]);
    expect(failed[0]?.reason).toContain('- test/greet.test.mjs:4: "T-0001"');
    expect(failed[0]?.reason).toContain('- PREVIEW.md:3: "T-0001"');
    // The instruction reached the builder's next attempt; no reviewer ran before it.
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('test/greet.test.mjs:4: "T-0001"');
    const reviewerCalls = harness.runner.requests.filter((r) => r.machine.endsWith("Reviewer"));
    const firstReviewer = harness.runner.requests.findIndex((r) => r.machine.endsWith("Reviewer"));
    const secondBuilder = harness.runner.requests.findLastIndex((r) => r.machine === "builder");
    expect(firstReviewer).toBeGreaterThan(secondBuilder);
    expect(new Set(reviewerCalls.map((r) => r.machine)).size).toBe(reviewerCalls.length);
    const second = CiReportSchema.parse(
      await readJson(harness, id, "03-verify/I1-a2/ci-report.json"),
    );
    expect(second.passed).toBe(true);

    const merged = await harness.orchestrator.approveChange(harness.env.tenantId, id, {
      decidedBy: OPERATOR,
    });
    expect(merged.status).toBe("merged");

    // A delivery of the default branch (what `apptoria publish` pushes) holds no task id.
    const publisher = new GitRemotePublisher({ noHooksDir: join(harness.base, "no-hooks") });
    const plan = await publisher.prepareDelivery(harness.project, {
      defaultBranch: "main",
      message: "Release 2026-12-10",
      identity: { name: "Test", email: "test@example.com" },
    });
    const commit = plan.commit as string;
    const files = git(harness.repo, "ls-tree", "-r", "--name-only", commit).split("\n");
    expect(files).toContain("PREVIEW.md");
    expect(files).toContain("test/greet.test.mjs");
    expect(files.some((f) => f.startsWith("brain/"))).toBe(false);
    for (const file of files) {
      expect(git(harness.repo, "show", `${commit}:${file}`), file).not.toMatch(
        /T-\d{3,}|apptoria/i,
      );
    }
    expect(git(harness.repo, "log", "-1", "--format=%B", commit)).toBe("Release 2026-12-10");
  });
});
