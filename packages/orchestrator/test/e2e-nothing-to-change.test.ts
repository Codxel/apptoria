import { execFileSync } from "node:child_process";
import type { FactoryConfig } from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import type { FakeHandler } from "../../adapters/src/index.js";
import { ALLOWED_TRANSITIONS } from "../src/index.js";
import {
  analysis,
  builderOutput,
  buildStep,
  type Harness,
  makeHarness,
  point,
  question,
  readJson,
  ScriptedChannel,
  simpleHandlers,
  spec,
  startTask,
  stateSequence,
  testConfig,
} from "./helpers.js";

/**
 * Repeat trial of milestone 8 (task T-0017): a task with nothing to build closes by itself with
 * "Nothing to change: <reason>", with no builder, reviewers, risk gate, or merge.
 */

const REVIEWERS = ["securityReviewer", "uxReviewer", "uiReviewer", "codeReviewer"];
const ALREADY = "The list already has a status filter.";

const requestsOf = (h: Harness, machine: string, mode?: string) =>
  h.runner.requests.filter((r) => r.machine === machine && (mode === undefined || r.mode === mode));

function expectNothingAfter(h: Harness, from: "analysis" | "build"): void {
  if (from === "analysis") expect(requestsOf(h, "builder")).toHaveLength(0);
  for (const reviewer of REVIEWERS) expect(requestsOf(h, reviewer)).toHaveLength(0);
  expect(requestsOf(h, "approver")).toHaveLength(0);
  expect(requestsOf(h, "riskClassifier")).toHaveLength(0);
}

async function events(h: Harness, id: string) {
  const text =
    (await h.runLog.readText({ tenantId: h.env.tenantId, taskId: id }, "events.jsonl")) ?? "";
  return text
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as { type: string; note?: string; data?: Record<string, unknown> });
}

describe("a task with nothing to do closes by itself", { timeout: 300_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });
  async function harness(options: Parameters<typeof makeHarness>[0]): Promise<Harness> {
    const h = await makeHarness(options);
    harnesses.push(h);
    return h;
  }

  it("adds only the two edges into done", () => {
    expect(ALLOWED_TRANSITIONS.analyzing).toContain("done");
    expect(ALLOWED_TRANSITIONS.verifying).toContain("done");
    expect(ALLOWED_TRANSITIONS.building).not.toContain("done");
  });

  it("closes from the analysis when the Supervisor says the request is already satisfied", async () => {
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep({})),
        "supervisor:analyze": () => ({
          structuredOutput: analysis(
            [point("P1", { source: { kind: "user", quote: "status filter" } })],
            [],
            { nothingToChange: ALREADY },
          ),
        }),
      },
    });
    const { id, record } = await startTask(h, "Add a status filter to the list");
    expect(record.state).toBe("done");
    expect(record.note).toBe(`Nothing to change: ${ALREADY}`);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(0);
    expectNothingAfter(h, "analysis");
    expect(await readJson(h, id, "01-spec/spec.json")).toBeUndefined();
    expect((await stateSequence(h, id)).slice(-2)).toEqual(["analyzing", "done"]);
    const notice = (await events(h, id)).find((e) => e.data?.nothingToChange === true);
    expect(notice?.data).toMatchObject({ source: "analysis" });
    expect(h.notifier.notices.at(-1)?.message).toBe(`Done with nothing to change: ${ALREADY}`);
  });

  it("closes right after the answers when the Operator picks an option that means nothing to build", async () => {
    const asked = question("Q1", ["P2"], {
      question: "The list already filters by status. What else should change?",
      options: [
        { id: "a", text: "Add a filter by date" },
        { id: "b", text: "Nothing more" },
      ],
      no_work_options: ["b"],
    });
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep({})),
        "supervisor:analyze": () => ({
          structuredOutput: analysis(
            [
              point("P1", { source: { kind: "user", quote: "status filter" } }),
              point("P2", { resolution: "", source: { kind: "question", questionId: "Q1" } }),
            ],
            [asked],
          ),
        }),
      },
      channel: new ScriptedChannel([
        {
          kind: "answered",
          answers: [{ id: "Q1", selection: ["b"], answered_by: "operator" }],
          unanswered: [],
        },
      ]),
    });
    const { id, record } = await startTask(h, "Add a status filter to the list");
    expect(record.state).toBe("done");
    expect(record.note).toBe(
      'Nothing to change: the answer to Q1 (The list already filters by status. What else should change?) chose "Nothing more"',
    );
    // No second analysis, no plan: the answer settled it.
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "plan")).toHaveLength(0);
    expectNothingAfter(h, "analysis");
    // The option list for the requester does not carry the internal marker.
    const client = (await readJson(h, id, "00-analysis/round-1/questionnaire.json")) as {
      questions: Record<string, unknown>[];
    };
    expect(client.questions[0]).not.toHaveProperty("no_work_options");
  });

  it("goes on as before when the answer adds free text to a no-work option", async () => {
    const asked = question("Q1", ["P2"], { no_work_options: ["b"] });
    const h = await harness({
      handlers: {
        ...simpleHandlers(buildStep({ "src/greet.mjs": "export const greet = () => 'Hi';\n" })),
        "supervisor:analyze": [
          () => ({
            structuredOutput: analysis(
              [
                point("P1", { source: { kind: "user", quote: "greeting helper" } }),
                point("P2", { resolution: "", source: { kind: "question", questionId: "Q1" } }),
              ],
              [asked],
            ),
          }),
          () => ({
            structuredOutput: analysis([
              point("P1", { source: { kind: "user", quote: "greeting helper" } }),
            ]),
          }),
        ],
      },
      channel: new ScriptedChannel([
        {
          kind: "answered",
          answers: [
            {
              id: "Q1",
              selection: ["b"],
              free_text: "but also say hi",
              instruction: "Also say hi.",
              answered_by: "operator",
            },
          ],
          unanswered: [],
        },
      ]),
    });
    const { record } = await startTask(h, "Add a greeting helper");
    expect(record.state).toBe("human_review");
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(2);
  });

  it("closes from the light path when the light analysis says there is nothing to change", async () => {
    const config: FactoryConfig = { ...testConfig(), supervisor: { lightPath: true } };
    const h = await harness({
      config,
      handlers: {
        ...simpleHandlers(buildStep({})),
        "supervisor:light": () => ({
          structuredOutput: {
            analysis: analysis(
              [point("P1", { source: { kind: "user", quote: "status filter" } })],
              [],
              { nothingToChange: ALREADY },
            ),
            plan: spec(1),
          },
        }),
      },
    });
    const { id, record } = await startTask(h, "Add a status filter to the list");
    expect(record.state).toBe("done");
    expect(record.note).toBe(`Nothing to change: ${ALREADY}`);
    expect(requestsOf(h, "supervisor", "light")).toHaveLength(1);
    expect(requestsOf(h, "supervisor", "analyze")).toHaveLength(0);
    expectNothingAfter(h, "analysis");
    expect(await readJson(h, id, "01-spec/light/light.json")).toMatchObject({
      status: "nothing_to_change",
    });
  });

  it("closes after a build with no commit, with the builder's reason, and runs no review or risk gate", async () => {
    const h = await harness({
      handlers: simpleHandlers(
        buildStep(
          {},
          {
            commit: false,
            output: { ...builderOutput, summary: "The status filter already exists in the list." },
          },
        ),
      ),
    });
    const { id, record } = await startTask(h, "Add a status filter to the list");
    expect(record.state).toBe("done");
    expect(record.note).toBe(
      "Nothing to change: the builder made no change: The status filter already exists in the list.",
    );
    expect(requestsOf(h, "builder")).toHaveLength(1);
    expectNothingAfter(h, "build");
    expect((await stateSequence(h, id)).slice(-2)).toEqual(["verifying", "done"]);
    // The worktree is gone and the empty branch with it.
    const run = (await readJson(h, id, "run.json")) as { workspace?: { branch: string } };
    expect(run.workspace?.branch).toBeDefined();
    const branches = execFileSync("git", ["branch", "--list", run.workspace?.branch ?? ""], {
      cwd: h.repo,
    });
    expect(branches.toString().trim()).toBe("");
  });

  it("closes after a build whose only commit is empty", async () => {
    const empty: FakeHandler = async (req) => {
      execFileSync("git", ["commit", "--allow-empty", "-m", "chore: check the filter"], {
        cwd: req.cwd,
        env: { ...process.env, ...req.env },
      });
      return { structuredOutput: { ...builderOutput, summary: "Nothing was missing." } };
    };
    const h = await harness({ handlers: simpleHandlers(empty) });
    const { record } = await startTask(h, "Add a status filter to the list");
    expect(record.state).toBe("done");
    expect(record.note).toBe("Nothing to change: the builder made no change: Nothing was missing.");
    expectNothingAfter(h, "build");
  });

  it("keeps the commit check when the builder failed and changed nothing", async () => {
    const h = await harness({
      handlers: simpleHandlers(
        buildStep({}, { commit: false, output: { ...builderOutput, status: "failed" } }),
      ),
    });
    const { record } = await startTask(h, "Add a status filter to the list");
    expect(record.state).toBe("blocked");
    expect(record.note).toContain("CI failed");
  });
});
