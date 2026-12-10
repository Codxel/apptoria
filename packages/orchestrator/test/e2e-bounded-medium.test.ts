import { MergeDecisionSchema, RiskGateCheckSchema, RiskSchema } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  autoMergeConfig,
  buildStep,
  COPY_CHANGE_FILES,
  changesRequested,
  expectOnlyLowAutoMerges,
  finding,
  fixBuilder,
  git,
  type Harness,
  makeHarness,
  readJson,
  reviewerReply,
  riskReply,
  simpleHandlers,
  startTask,
} from "./helpers.js";

/** Milestone 8 items 13 and 14 (decision 0027): bounded medium auto merge and Operator acceptance. */

const WELCOME = "src/components/Welcome.tsx";
const mediumFinding = () => finding("code", 1, "medium", { file: WELCOME, category: "naming" });

async function gateOf(h: Harness, id: string) {
  return RiskGateCheckSchema.parse(await readJson(h, id, "06-risk/risk-gate.json"));
}

async function riskOf(h: Harness, id: string) {
  return RiskSchema.parse(await readJson(h, id, "06-risk/risk.json"));
}

describe("bounded medium auto merge (milestone 8 items 13 and 14)", { timeout: 180_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) {
      // Every automatic merge is low, or medium through the bounded check.
      await expectOnlyLowAutoMerges(h);
      await h.dispose();
    }
  });
  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }

  it("merges a bounded medium change with no Operator call", async () => {
    const h = await harness({
      config: autoMergeConfig(),
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        riskClassifier: () => riskReply("medium", ["The welcome text shows on every page."]),
      },
    });
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("done");
    expect(await riskOf(h, id)).toMatchObject({ final: "medium", rules: { level: "low" } });
    expect(await gateOf(h, id)).toMatchObject({
      conclusion: "success",
      risk: "medium",
      blockers: [],
      boundedMedium: { eligible: true },
      title: "Risk: medium. Merges automatically.",
    });
    const decision = MergeDecisionSchema.parse(await readJson(h, id, "06-risk/decision.json"));
    expect(decision).toMatchObject({
      decision: "auto_merged",
      role: "factory",
      risk: { final: "medium", gate: "success", boundedMedium: true },
    });
    expect(git(h.repo, "rev-parse", "main^2")).toBe(decision.headSha);
    const events = await h.store.events(h.env.tenantId, id);
    expect(events.find((e) => e.to === "merged")?.note).toMatch(
      /^Merged automatically into main as [0-9a-f]{12} \(risk medium\)\. Nothing was pushed$/,
    );
  });

  it("waits for the Operator when the review took two rounds, and names the condition", async () => {
    const h = await harness({
      config: autoMergeConfig(),
      handlers: {
        ...simpleHandlers([buildStep(COPY_CHANGE_FILES), fixBuilder()]),
        codeReviewer: [() => reviewerReply([mediumFinding()]), () => reviewerReply()],
        approver: () =>
          changesRequested([{ findingId: "CODE-1", instruction: "Rename the component." }]),
        riskClassifier: () => riskReply("medium", ["The welcome text shows on every page."]),
      },
    });
    const mainBefore = git(h.repo, "rev-parse", "main");
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("human_review");
    expect(record.note).toMatch(
      /^Risk medium: The welcome text shows on every page\. Not merged automatically: 2 review rounds\. Waiting for your review\. Branch factory\//,
    );
    const gate = await gateOf(h, id);
    expect(gate).toMatchObject({
      conclusion: "action_required",
      risk: "medium",
      blockers: ["risk_medium"],
      boundedMedium: { eligible: false, failed: "review", detail: "2 review rounds" },
      summary: "Waiting for approval because the change is medium risk (2 review rounds).",
    });
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    expect(await readJson(h, id, "06-risk/decision.json")).toBeUndefined();
  });

  it("does not raise the risk for an Operator-accepted finding, and does not merge on its own", async () => {
    const h = await harness({
      config: autoMergeConfig({ maxApprovalRounds: 1 }),
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        codeReviewer: () => reviewerReply([mediumFinding()]),
        approver: () =>
          changesRequested([{ findingId: "CODE-1", instruction: "Rename the component." }]),
        riskClassifier: () => riskReply("low"),
      },
    });
    const mainBefore = git(h.repo, "rev-parse", "main");
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("blocked");
    await h.orchestrator.acceptFindings(h.env.tenantId, id, {
      findingIds: ["CODE-1"],
      reason: "The name follows the product glossary.",
      acceptedBy: h.env.operator,
    });
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    // The acceptance is not a waiver: no M7, so the risk stays low.
    const risk = await riskOf(h, id);
    expect(risk.final).toBe("low");
    expect(risk.rules.hits.map((hit) => hit.rule)).not.toContain("M7");
    expect(await readJson(h, id, "06-risk/round-1/input.json")).toMatchObject({
      waivedFindings: 0,
    });
    // It still needs the Operator's approval.
    expect(await gateOf(h, id)).toMatchObject({
      conclusion: "action_required",
      risk: "low",
      blockers: ["operator_accepted"],
    });
    expect(final.note).toMatch(
      /^Risk low, not merged automatically: a review finding was accepted without a change\. Waiting for your review/,
    );
    expect(git(h.repo, "rev-parse", "main")).toBe(mainBefore);
    expect(await readJson(h, id, "06-risk/decision.json")).toBeUndefined();
  });

  it("reports the condition for a medium change with an accepted finding", async () => {
    const h = await harness({
      config: autoMergeConfig({ maxApprovalRounds: 1 }),
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        codeReviewer: () => reviewerReply([mediumFinding()]),
        approver: () =>
          changesRequested([{ findingId: "CODE-1", instruction: "Rename the component." }]),
        riskClassifier: () => riskReply("medium", ["The welcome text shows on every page."]),
      },
    });
    const { id } = await startTask(h, "Change the welcome text");
    await h.orchestrator.acceptFindings(h.env.tenantId, id, {
      findingIds: ["CODE-1"],
      reason: "The name follows the product glossary.",
      acceptedBy: h.env.operator,
    });
    const final = await h.orchestrator.run(h.env.tenantId, id);
    expect(final.state).toBe("human_review");
    expect((await riskOf(h, id)).final).toBe("medium");
    expect(await gateOf(h, id)).toMatchObject({
      blockers: ["risk_medium", "operator_accepted"],
      boundedMedium: {
        eligible: false,
        failed: "operator_accepted",
        detail: "you accepted a finding",
      },
    });
    expect(final.note).toContain("Not merged automatically: you accepted a finding.");
  });

  it("keeps every medium change for the Operator when the setting is off", async () => {
    const config = autoMergeConfig();
    const h = await harness({
      config: { ...config, risk: { ...config.risk, boundedMediumAutoMerge: false } },
      handlers: {
        ...simpleHandlers(buildStep(COPY_CHANGE_FILES)),
        riskClassifier: () => riskReply("medium", ["The welcome text shows on every page."]),
      },
    });
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("human_review");
    expect(await gateOf(h, id)).toMatchObject({
      blockers: ["risk_medium"],
      boundedMedium: { eligible: false, detail: "automatic merge of medium changes is off" },
    });
  });
});
