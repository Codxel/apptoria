import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import {
  AnalysisSchema,
  AnswersSchema,
  ArtifactEntrySchema,
  BuildReportSchema,
  CiReportSchema,
  ClientQuestionnaireSchema,
  CostSummarySchema,
  findLeaksIn,
  InternalQuestionnaireSchema,
  PlanApprovalSchema,
  SpecSchema,
  StepMetaSchema,
} from "@apptoria/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  analysis,
  buildStep,
  cleanReviewers,
  FABLE,
  git,
  type Harness,
  makeHarness,
  normalized,
  OPUS,
  passingFiles,
  point,
  question,
  readJson,
  ref,
  ScriptedChannel,
  spec,
  stateSequence,
} from "./helpers.js";

describe("end-to-end happy path (design 9.1)", { timeout: 120_000 }, () => {
  let h: Harness;
  let taskId: string;
  let mainBefore: string;

  beforeAll(async () => {
    const channel = new ScriptedChannel(
      [
        (q) => ({
          kind: "answered",
          answers: [{ id: q.questions[0]?.id ?? "Q1", selection: ["b"], answered_by: "operator" }],
          unanswered: [],
        }),
      ],
      [{ kind: "decided", decision: "approved" }],
    );
    h = await makeHarness({
      channel,
      handlers: {
        normalizer: () => normalized("Add a greeting helper"),
        "supervisor:analyze": [
          () => ({
            structuredOutput: analysis(
              [
                point("P1", { source: { kind: "user", quote: "greeting helper" } }),
                point("P2", {
                  source: { kind: "standard", name: "secure login" },
                  areas: ["auth"],
                }),
                point("P3", { resolution: "", source: { kind: "question", questionId: "Q1" } }),
              ],
              [question("Q1", ["P3"])],
            ),
          }),
          () => ({
            structuredOutput: analysis([
              point("P1", { source: { kind: "user", quote: "greeting helper" } }),
              point("P2", { source: { kind: "standard", name: "secure login" }, areas: ["auth"] }),
              point("P3", { source: { kind: "user", quote: "Welcome", answerTo: "Q1" } }),
            ]),
          }),
        ],
        "supervisor:plan": () => ({
          structuredOutput: spec(2, { sensitiveAreas: ["auth"] }),
        }),
        builder: [buildStep(passingFiles(1)), buildStep(passingFiles(2))],
        ...cleanReviewers(),
      },
    });
    mainBefore = git(h.repo, "rev-parse", "main");
    const created = await h.orchestrator.createTask({
      text: "Add a greeting helper",
      project: h.project,
    });
    taskId = created.task.id;
    await h.orchestrator.run(h.env.tenantId, taskId);
  });

  afterAll(async () => {
    await h.dispose();
  });

  it("walks the exact state sequence through review, approval, and risk to human_review", async () => {
    expect(await stateSequence(h, taskId)).toEqual([
      "queued",
      "analyzing",
      "awaiting_answers",
      "analyzing",
      "plan_ready",
      "plan_review",
      "building",
      "verifying",
      "building",
      "verifying",
      "reviewing",
      "approving",
      "risk",
      "human_review",
    ]);
    const record = await h.store.get(h.env.tenantId, taskId);
    expect(record?.state).toBe("human_review");
    expect(record?.note).toMatch(
      /^Risk high: The spec declares a sensitive area\. Waiting for your review\. Branch factory\/T-0001-add-a-greeting-helper$/,
    );
    const events = await h.store.events(h.env.tenantId, taskId);
    expect(events.map((e) => e.note)).toContain(
      "Approved in round 1. Classifying risk. Branch factory/T-0001-add-a-greeting-helper",
    );
    expect(events.map((e) => e.note)).toContain(
      "Verified. Review round 1. Branch factory/T-0001-add-a-greeting-helper",
    );
    expect(events.map((e) => e.note)).toContain(
      "4 reviews ready (round 1): 0 blocking, 0 findings",
    );
  });

  it("builds on a task branch in a worktree outside the repo and never moves main", async () => {
    const run = (await readJson(h, taskId, "run.json")) as {
      workspace: { path: string; branch: string };
    };
    expect(run.workspace.branch).toBe("factory/T-0001-add-a-greeting-helper");
    const rel = relative(resolve(h.repo), resolve(run.workspace.path));
    expect(rel.startsWith("..")).toBe(true);
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    const log = git(h.repo, "log", "--format=%s", `main..${run.workspace.branch}`).split("\n");
    expect(log).toHaveLength(2);
    expect(git(h.repo, "status", "--porcelain")).toBe("");
    expect(existsSync(join(h.repo, "src"))).toBe(false);
  });

  it("writes every artifact with its schema", async () => {
    const r = (p: string) => readJson(h, taskId, p);
    for (const n of [1, 2]) {
      AnalysisSchema.parse(await r(`00-analysis/round-${n}/analysis.json`));
      StepMetaSchema.parse(await r(`00-analysis/round-${n}/meta.json`));
    }
    InternalQuestionnaireSchema.parse(await r("00-analysis/round-1/questionnaire.internal.json"));
    const client = ClientQuestionnaireSchema.parse(
      await r("00-analysis/round-1/questionnaire.json"),
    );
    expect(JSON.stringify(client)).not.toContain("internal_reason");
    AnswersSchema.parse(await r("00-analysis/round-1/answers.json"));
    SpecSchema.parse(await r("01-spec/spec.json"));
    const approval = PlanApprovalSchema.parse(await r("00-analysis/approval.json"));
    expect(approval.decision).toBe("approved");
    expect(approval.reasons).toContain("auth");
    const runRef = ref(h, taskId);
    expect(await h.runLog.readText(runRef, "00-analysis/plan.internal.md")).toContain("Sources");
    expect(await h.runLog.readText(runRef, "00-analysis/plan.md")).toContain("Goal");
    expect(await h.runLog.readText(runRef, "01-spec/output.md")).toContain("Spec for");
    for (const inc of ["I1", "I2"]) {
      BuildReportSchema.parse(await r(`02-build/${inc}-a1/build-report.json`));
      StepMetaSchema.parse(await r(`02-build/${inc}-a1/meta.json`));
      const ci = CiReportSchema.parse(await r(`03-verify/${inc}-a1/ci-report.json`));
      expect(ci.passed).toBe(true);
      expect(ci.checks.map((c) => c.name)).toEqual(["commit", "traces", "lint", "types", "test"]);
    }
    StepMetaSchema.parse(await r("intake/meta.json"));
    StepMetaSchema.parse(await r("01-spec/meta.json"));
  });

  it("derives cost.json from the metas with the Supervisor cost separate", async () => {
    const runRef = ref(h, taskId);
    const metaPaths = (await h.runLog.list(runRef, "")).filter((p) =>
      /meta(\.attempt-\d+)?\.json$/.test(p),
    );
    let total = 0;
    let supervisor = 0;
    for (const p of metaPaths) {
      const meta = StepMetaSchema.parse(await h.runLog.readJson(runRef, p));
      expect(meta.model).toBeTruthy();
      expect(meta.result).toBe("success");
      total += meta.costUsd;
      if (meta.machine === "supervisor") supervisor += meta.costUsd;
    }
    const cost = CostSummarySchema.parse(await h.runLog.readJson(runRef, "cost.json"));
    expect(cost.totalUsd).toBeCloseTo(total, 10);
    expect(cost.supervisorUsd).toBeCloseTo(supervisor, 10);
    expect(cost.supervisorUsd).toBeGreaterThan(0);
    expect(cost.supervisorUsd).toBeLessThan(cost.totalUsd);
  });

  it("runs the Supervisor on Fable with the Opus fallback and read-only tools", () => {
    const supervisor = h.runner.requests.filter((r) => r.machine === "supervisor");
    expect(supervisor).toHaveLength(3);
    for (const req of supervisor) {
      expect(req.provider).toBe("anthropic");
      expect(req.model).toBe(FABLE);
      expect(req.fallbackModel).toBe(OPUS);
      expect(req.tools).toEqual(["Read", "Glob", "Grep"]);
      expect(req.additionalDirectories).toEqual([h.env.factoryBrainDir]);
    }
    const builder = h.runner.requests.filter((r) => r.machine === "builder");
    expect(builder).toHaveLength(2);
    for (const req of builder) {
      expect(req.model).toBe(OPUS);
      // Milestone 8 item 25: the product repo's own identity, never a factory one.
      expect(req.env?.GIT_AUTHOR_NAME).toBe(git(h.repo, "config", "user.name"));
      expect(req.env?.GIT_COMMITTER_EMAIL).toBe(git(h.repo, "config", "user.email"));
      expect(req.tools).toEqual(["Read", "Write", "Edit", "Glob", "Grep", "Bash"]);
    }
  });

  it("writes only leak-free client artifacts and an event per transition", async () => {
    const runDir = join(h.env.runsDir, taskId);
    const manifest = readFileSync(join(runDir, "manifest.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => ArtifactEntrySchema.parse(JSON.parse(l)));
    const client = manifest.filter((e) => e.audience === "client");
    expect(client.map((e) => e.path).sort()).toEqual([
      "00-analysis/plan.md",
      "00-analysis/round-1/questionnaire.json",
    ]);
    for (const entry of client) {
      const text = readFileSync(join(runDir, ...entry.path.split("/")), "utf8");
      expect(findLeaksIn(text, { extraTerms: [FABLE, OPUS] })).toEqual([]);
    }
    const events = readFileSync(join(runDir, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as { type: string; to?: string });
    expect(events.filter((e) => e.type === "transition").map((e) => e.to)).toEqual(
      await stateSequence(h, taskId),
    );
  });
});
