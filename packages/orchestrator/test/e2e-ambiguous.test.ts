import {
  ClientQuestionnaireSchema,
  findLeaksIn,
  PlanApprovalSchema,
  type SupervisorAnalyzeOutput,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  analysis,
  FABLE,
  type Harness,
  makeHarness,
  normalized,
  OPUS,
  point,
  question,
  readJson,
  ref,
  ScriptedChannel,
  spec,
  stateSequence,
} from "./helpers.js";

const TEXT = "Add driver accounts so each driver sees their orders";
const PROJECT_DECISION = "brain/decisions/0001-database.md";
const FACTORY_DECISION = "brain/decisions/0003-auth.md";

const repoFiles = {
  [PROJECT_DECISION]:
    "# 0001. Postgres for orders\n\n- Status: accepted\n- Tags: data\n\n## Decision\n\nOrders live in Postgres.\n",
  "brain/glossary.md": "# Glossary\n\n- Driver: a person who delivers orders.\n",
};

function round1(projectPath = PROJECT_DECISION): SupervisorAnalyzeOutput {
  return analysis(
    [
      point("P1", {
        topic: "data",
        statement: "Orders are stored in the existing database.",
        resolution: "Driver accounts reuse the current orders database.",
        source: { kind: "brain", layer: "project", path: projectPath },
        areas: ["data_model"],
      }),
      point("P2", {
        topic: "roles",
        statement: "Drivers sign in with a session.",
        resolution: "Sign in keeps a server session.",
        source: { kind: "brain", layer: "factory", path: FACTORY_DECISION },
        areas: ["auth"],
      }),
      point("P3", {
        topic: "quality",
        statement: "Login is secure.",
        resolution: "Passwords are hashed and attempts are limited.",
        source: { kind: "standard", name: "secure login" },
        areas: ["auth"],
      }),
      point("P4", {
        topic: "screens",
        statement: "Each driver has an orders screen.",
        resolution: "A screen lists the orders of the signed in driver.",
        source: { kind: "user", quote: "each driver sees their orders" },
        areas: ["ui"],
      }),
      point("P5", {
        topic: "roles",
        statement: "Which orders a driver sees.",
        resolution: "",
        source: { kind: "question", questionId: "Q1" },
        impact: "medium",
        areas: ["auth"],
      }),
    ],
    [
      question("Q1", ["P5"], {
        topic: "roles",
        question: "Which orders can each driver see?",
        why_it_matters: "Defines permissions and which screens each role sees.",
        options: [
          { id: "a", text: "Only their own" },
          { id: "b", text: "All orders in their zone" },
          { id: "c", text: "All orders" },
        ],
        suggestion: ["a"],
        if_unanswered: "We will assume only their own orders.",
      }),
    ],
  );
}

function round2(): SupervisorAnalyzeOutput {
  const first = round1();
  return analysis([
    ...first.points.slice(0, 4),
    point("P5", {
      topic: "roles",
      statement: "Each driver sees only their own orders.",
      resolution: "The orders screen filters by the signed in driver.",
      source: { kind: "assumption", questionId: "Q1" },
      impact: "medium",
      areas: ["auth"],
    }),
  ]);
}

describe("ambiguous requirement (design 9.2)", { timeout: 120_000 }, () => {
  let h: Harness | undefined;
  afterEach(async () => {
    await h?.dispose();
    h = undefined;
  });

  it("asks one question, plans with assumptions, and requires approval", async () => {
    h = await makeHarness({
      repoFiles,
      handlers: {
        normalizer: () => normalized("Add driver accounts"),
        "supervisor:analyze": [
          () => ({ structuredOutput: round1() }),
          () => ({ structuredOutput: round2() }),
        ],
        "supervisor:plan": () => ({
          structuredOutput: spec(1, { affectedFiles: ["src/orders.mjs"] }),
        }),
      },
    });
    const created = await h.orchestrator.createTask({ text: TEXT, project: h.project });
    const id = created.task.id;

    // First stop: one question, client version without internal fields.
    let record = await h.orchestrator.run(h.env.tenantId, id);
    expect(record.state).toBe("awaiting_answers");
    expect(record.note).toBe("1 question, round 1");
    const client = ClientQuestionnaireSchema.parse(
      await readJson(h, id, "00-analysis/round-1/questionnaire.json"),
    );
    expect(client.questions).toHaveLength(1);
    expect(JSON.stringify(client)).not.toContain("internal_reason");
    expect(JSON.stringify(client)).not.toContain("point_ids");

    // The requester leaves it unanswered; round 2 turns it into an assumption.
    await h.orchestrator.submitAnswers(h.env.tenantId, id, [], ["Q1"]);
    record = await h.orchestrator.run(h.env.tenantId, id);
    expect(record.state).toBe("plan_review");
    expect(record.note).toBe("data_model, auth, unanswered_assumptions");
    expect(await stateSequence(h, id)).toEqual([
      "queued",
      "analyzing",
      "awaiting_answers",
      "analyzing",
      "plan_ready",
      "plan_review",
    ]);

    const internal = (await h.runLog.readText(ref(h, id), "00-analysis/plan.internal.md")) ?? "";
    expect(internal).toContain("Resolved with the brain");
    expect(internal).toContain(`project: ${PROJECT_DECISION}`);
    expect(internal).toContain(`factory: ${FACTORY_DECISION}`);
    expect(internal).toContain("Assumption (unanswered): Q1");

    const plan = (await h.runLog.readText(ref(h, id), "00-analysis/plan.md")) ?? "";
    const assumptions = plan.split("## Assumptions we made")[1] ?? "";
    expect(assumptions).toContain("Each driver sees only their own orders.");
    expect(findLeaksIn(plan, { extraTerms: [FABLE, OPUS], requesterText: TEXT })).toEqual([]);
    expect(plan).not.toContain("brain");

    // The plan was shown to the Operator, then the channel deferred; no approval recorded yet.
    expect(h.channel.plans).toHaveLength(1);
    expect(await readJson(h, id, "00-analysis/approval.json")).toBeUndefined();

    // Approving through the API records the reasons.
    await h.orchestrator.decidePlan(h.env.tenantId, id, {
      decision: "refine",
      comments: "Zone supervisors also need access later.",
      decidedBy: "operator",
      role: "operator",
    });
    const approval = PlanApprovalSchema.parse(await readJson(h, id, "00-analysis/approval.json"));
    expect(approval.decision).toBe("refine");
    expect(approval.reasons).toEqual(["data_model", "auth", "unanswered_assumptions"]);
    expect((await h.store.get(h.env.tenantId, id))?.state).toBe("analyzing");
  });

  it("blocks when a brain citation does not exist, after one retry", async () => {
    h = await makeHarness({
      repoFiles,
      channel: new ScriptedChannel(),
      handlers: {
        normalizer: () => normalized("Add driver accounts"),
        "supervisor:analyze": () => ({ structuredOutput: round1("brain/decisions/9999-nope.md") }),
      },
    });
    const created = await h.orchestrator.createTask({ text: TEXT, project: h.project });
    const record = await h.orchestrator.run(h.env.tenantId, created.task.id);
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("brain/decisions/9999-nope.md");
    const analyze = h.runner.requests.filter((r) => r.mode === "analyze");
    expect(analyze).toHaveLength(2);
    expect(analyze[1]?.prompt).toContain("Your previous answer was rejected");
    expect(await readJson(h, created.task.id, "00-analysis/round-1/analysis.json")).toBeUndefined();
    expect(
      await readJson(h, created.task.id, "00-analysis/round-1/meta.attempt-1.json"),
    ).toBeDefined();
  });
});
