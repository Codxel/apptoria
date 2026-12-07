import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ArtifactEntrySchema,
  BacklogNoteSchema,
  type RunLog,
  ScopeRulingSchema,
  VerdictSchema,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler } from "../../adapters/src/index.js";
import {
  buildStep,
  changesRequested,
  finding,
  fixBuilder,
  type Harness,
  makeHarness,
  passingFiles,
  readJson,
  ref,
  reviewerReply,
  simpleHandlers,
  startTask,
  testConfig,
} from "./helpers.js";

const SEC1 = () => finding("security", 1, "critical");
const FIX_SEC1 = [{ findingId: "SEC-1", instruction: "Use a parameterized query." }];

const count = (h: Harness, machine: string, mode?: string) =>
  h.runner.requests.filter((r) => r.machine === machine && (mode === undefined || r.mode === mode))
    .length;

function notes(h: Harness, id: string): string[] {
  const text = readFileSync(join(h.env.runsDir, id, "events.jsonl"), "utf8");
  return text
    .trim()
    .split("\n")
    .map((l) => (JSON.parse(l) as { note?: string }).note ?? "");
}

function crashOn(path: string): { wrap: (inner: RunLog) => RunLog } {
  let crash = true;
  return {
    wrap: (inner) => ({
      ...inner,
      writeJson: async (r, p, value, audience) => {
        if (crash && p === path) {
          crash = false;
          throw new Error("simulated crash");
        }
        return inner.writeJson(r, p, value, audience);
      },
      writeText: (...args) => inner.writeText(...args),
      writeBytes: (...args) => inner.writeBytes(...args),
      readJson: (...args) => inner.readJson(...args),
      readText: (...args) => inner.readText(...args),
      appendLine: (...args) => inner.appendLine(...args),
      list: (...args) => inner.list(...args),
      localDir: (...args) => inner.localDir(...args),
      acquireLock: (...args) => inner.acquireLock(...args),
    }),
  };
}

describe("end-to-end approving (milestone 2 design 9)", { timeout: 180_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    const [first, ...reopened] = harnesses.splice(0);
    for (const h of reopened) await h.close();
    await first?.dispose();
  });

  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }

  it("blocks when the approver approves with a blocking finding open (test 2)", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        securityReviewer: () => reviewerReply([SEC1()]),
        approver: () => ({
          structuredOutput: {
            decision: "approve",
            changes: [],
            waived: [],
            reasoning: "Looks fine to me.",
          },
        }),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toMatch(/^Approver step failed \(validation, cause /);
    expect(record.note).toContain("approve is not allowed while blocking findings are open");
    const run = (await readJson(h, id, "run.json")) as { blockedFrom?: string };
    expect(run.blockedFrom).toBe("approving");
    expect(count(h, "approver")).toBe(2);
    expect(await readJson(h, id, "05-approve/round-1/meta.json")).toBeDefined();
    expect(await readJson(h, id, "05-approve/round-1/meta.attempt-1.json")).toBeDefined();
    expect(await readJson(h, id, "05-approve/verdict-1.json")).toBeUndefined();
  });

  it("blocks after the round limit, then a fresh cycle after the unblock ends at human_review (test 3)", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers([
          buildStep(passingFiles(1)),
          fixBuilder(),
          fixBuilder(),
          fixBuilder(),
          fixBuilder(),
        ]),
        securityReviewer: [
          () => reviewerReply([SEC1()]),
          () => reviewerReply([SEC1()]),
          () => reviewerReply([SEC1()]),
          () => reviewerReply(),
        ],
        approver: () => changesRequested(FIX_SEC1),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toMatch(/^3 review rounds without approval\. Pending: SEC-1 critical /);
    const run = (await readJson(h, id, "run.json")) as { blockedFrom?: string };
    expect(run.blockedFrom).toBe("approving");
    for (const n of [1, 2, 3]) {
      expect(
        VerdictSchema.parse(await readJson(h, id, `05-approve/verdict-${n}.json`)),
      ).toMatchObject({ round: n, decision: "changes_requested" });
    }
    expect(await readJson(h, id, "05-approve/verdict-4.json")).toBeUndefined();
    expect(count(h, "builder")).toBe(3);

    await h.orchestrator.unblock(h.env.tenantId, id, "Switch to prepared statements.");
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("building");
    const after = (await readJson(h, id, "run.json")) as { fixRound?: number; attempt: number };
    expect(after).toMatchObject({ fixRound: 3, attempt: 1 });

    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    expect((await h.store.events(h.env.tenantId, id)).map((e) => e.note)).toContainEqual(
      expect.stringMatching(/^Approved in round 4\./),
    );
    expect(final.note).toMatch(/^Risk medium: /);
    const builders = h.runner.requests.filter((r) => r.machine === "builder");
    expect(builders).toHaveLength(4);
    expect(builders[3]?.prompt).toContain("Switch to prepared statements.");
    expect(builders[3]?.prompt).toContain("SEC-1");
    expect(await readJson(h, id, "02-build/R3-a1/build-report.json")).toBeDefined();
    expect(VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-4.json"))).toMatchObject({
      decision: "approve",
      decidedBy: "rule",
    });
  });

  it("blocks after every round with maxApprovalRounds 1 (test 3)", async () => {
    const h = await harness({
      config: testConfig({ maxApprovalRounds: 1 }),
      handlers: {
        ...simpleHandlers([buildStep(passingFiles(1)), fixBuilder()]),
        securityReviewer: [() => reviewerReply([SEC1()]), () => reviewerReply()],
        approver: () => changesRequested(FIX_SEC1),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(record.note).toMatch(/^1 review rounds without approval\. Pending: SEC-1 critical /);
    expect(count(h, "builder")).toBe(1);
    await h.orchestrator.unblock(h.env.tenantId, id);
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    expect((await h.store.events(h.env.tenantId, id)).map((e) => e.note)).toContainEqual(
      expect.stringMatching(/^Approved in round 2\./),
    );
    expect(final.note).toMatch(/^Risk medium: /);
    expect(count(h, "approver")).toBe(1);
  });

  it("applies a saved verdict after a crash without calling the approver (test 4c)", async () => {
    const crash = crashOn("05-approve/round-1/meta.json");
    const handlers = {
      ...simpleHandlers([buildStep(passingFiles(1)), fixBuilder()]),
      securityReviewer: [() => reviewerReply([SEC1()]), () => reviewerReply()] as FakeHandler[],
      approver: () => changesRequested(FIX_SEC1),
    };
    const h = await harness({ handlers, wrapRunLog: crash.wrap });
    const created = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
    });
    const id = created.task.id;
    await expect(h.orchestrator.run(h.env.tenantId, id)).rejects.toThrow("simulated crash");
    expect(await readJson(h, id, "05-approve/verdict-1.json")).toBeDefined();
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("approving");

    const second = h.reopen({
      handlers: {
        ...simpleHandlers(fixBuilder()),
        securityReviewer: () => reviewerReply(),
        approver: () => {
          throw new Error("the approver must not run again");
        },
      },
    });
    harnesses.push(second);
    const record = await second.orchestrator.run(second.env.tenantId, id);
    expect(record.state).toBe("human_review");
    expect(second.runner.requests.filter((r) => r.machine === "approver")).toHaveLength(0);
    expect(second.runner.requests.map((r) => r.machine)[0]).toBe("builder");
    expect(await readJson(second, id, "02-build/R1-a1/build-report.json")).toBeDefined();
  });

  it("moves an out-of-scope finding to the backlog (test 8)", async () => {
    let scopeTools: string | undefined;
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        codeReviewer: () =>
          reviewerReply([
            finding("code", 1, "low"),
            finding("code", 2, "medium", { scopeChange: true }),
          ]),
        "supervisor:scope": (req) => {
          scopeTools = req.toolServers?.[0]?.name;
          return {
            structuredOutput: {
              rulings: [
                {
                  findingId: "CODE-2",
                  ruling: "out_of_scope",
                  reason: "The spec does not ask for caching.",
                  backlog: { title: "Cache greetings", description: "Add a cache for greetings." },
                },
              ],
            },
          };
        },
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(count(h, "supervisor", "scope")).toBe(1);
    expect(count(h, "approver")).toBe(0);
    expect(scopeTools).toBe("brain");
    const ruling = ScopeRulingSchema.parse(
      await readJson(h, id, "05-approve/round-1/scope-ruling.json"),
    );
    expect(ruling.rulings).toEqual([
      {
        findingId: "CODE-2",
        ruling: "out_of_scope",
        reason: "The spec does not ask for caching.",
        decidedBy: "supervisor",
      },
    ]);
    const verdict = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.json"));
    expect(verdict).toMatchObject({
      decision: "approve",
      decidedBy: "rule",
      outOfScope: ["CODE-2"],
    });
    const backlog = ((await h.runLog.readText(ref(h, id), "backlog.jsonl")) ?? "")
      .trim()
      .split("\n")
      .map((l) => BacklogNoteSchema.parse(JSON.parse(l)));
    expect(backlog).toHaveLength(1);
    expect(backlog[0]).toMatchObject({
      findingId: "CODE-2",
      reviewer: "code",
      severity: "medium",
      title: "Cache greetings",
      round: 1,
    });
    expect(notes(h, id)).toContain("Out-of-scope finding CODE-2 added to the backlog");
    expect(await readJson(h, id, "05-approve/round-1/scope/meta.json")).toBeDefined();
    // Audience (test 12): the backlog and the approval artifacts are internal.
    const manifest = readFileSync(join(h.env.runsDir, id, "manifest.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => ArtifactEntrySchema.parse(JSON.parse(l)));
    const review = manifest.filter(
      (e) => e.path.startsWith("05-approve/") || e.path === "backlog.jsonl",
    );
    expect(review.some((e) => e.path === "backlog.jsonl")).toBe(true);
    expect(review.every((e) => e.audience === "internal")).toBe(true);
  });

  it("keeps a flagged critical security finding in scope by rule (test 8)", async () => {
    const h = await harness({
      config: testConfig({ maxApprovalRounds: 1 }),
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        securityReviewer: () =>
          reviewerReply([finding("security", 1, "critical", { scopeChange: true })]),
        approver: () => changesRequested(FIX_SEC1),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("blocked");
    expect(count(h, "supervisor", "scope")).toBe(0);
    const ruling = ScopeRulingSchema.parse(
      await readJson(h, id, "05-approve/round-1/scope-ruling.json"),
    );
    expect(ruling.rulings).toMatchObject([
      { findingId: "SEC-1", ruling: "in_scope", decidedBy: "rule" },
    ]);
    expect(await readJson(h, id, "05-approve/round-1/scope/meta.json")).toBeUndefined();
    expect(await h.runLog.readText(ref(h, id), "backlog.jsonl")).toBeUndefined();
  });

  it("keeps flagged findings in scope with a notice when the scope step fails (test 8)", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep(passingFiles(1))),
        codeReviewer: () => reviewerReply([finding("code", 2, "medium", { scopeChange: true })]),
        "supervisor:scope": () => ({
          outcome: "error",
          cause: "unknown",
          structuredOutput: undefined,
          errors: ["scope crashed"],
        }),
        approver: () => ({
          structuredOutput: {
            decision: "approve",
            changes: [],
            waived: [{ findingId: "CODE-2", reason: "Acceptable for this change." }],
            reasoning: "Only a medium finding, waived.",
          },
        }),
      },
    });
    const { id, record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    const ruling = ScopeRulingSchema.parse(
      await readJson(h, id, "05-approve/round-1/scope-ruling.json"),
    );
    expect(ruling.rulings).toMatchObject([
      { findingId: "CODE-2", ruling: "in_scope", decidedBy: "rule" },
    ]);
    expect(notes(h, id).some((n) => n.startsWith("Scope step failed"))).toBe(true);
    const verdict = VerdictSchema.parse(await readJson(h, id, "05-approve/verdict-1.json"));
    expect(verdict).toMatchObject({ decision: "approve", decidedBy: "approver", outOfScope: [] });
    expect(count(h, "approver")).toBe(1);
  });
});
