import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ClientQuestionnaireSchema,
  findLeaksIn,
  type InternalQuestionnaire,
  LeakError,
  type Spec,
  SpecSchema,
  type Task,
} from "@apptoria/core";
import { afterEach, describe, expect, it } from "vitest";
import { FsRunLog } from "../../adapters/src/index.js";
import {
  renderPlanClient,
  renderPlanInternal,
  renderQuestionnaireText,
  renderSpecMarkdown,
  toClientQuestionnaire,
  writeClientArtifact,
} from "../src/index.js";
import { analysis, FABLE, OPUS, point, question, spec } from "./helpers.js";

const task = (language: "es" | "en"): Task => ({
  id: "T-0001",
  tenantId: "local",
  projectId: "demo",
  source: "manual",
  kind: "feature",
  title: language === "es" ? "Cuentas de repartidor" : "Driver accounts",
  description: "Add driver accounts so each driver sees their orders",
  attachments: [],
  priority: "normal",
  requestedBy: "operator",
  budgetUsd: 10,
  previews: { mode: "off" },
  language,
  createdAt: "2026-12-06T00:00:00.000Z",
});

const fullSpec: Spec = SpecSchema.parse({ ...spec(2), schemaVersion: 1, taskId: "T-0001" });

const points = [
  point("P1", {
    statement: "Orders live in the current database.",
    resolution: "Reuse the orders table.",
    source: { kind: "brain", layer: "project", path: "brain/decisions/0001-database.md" },
  }),
  point("P2", {
    statement: "Login is secure.",
    resolution: "Hash passwords.",
    source: { kind: "standard", name: "secure login" },
  }),
  point("P3", {
    statement: "Drivers see their orders.",
    resolution: "List the signed in driver's orders.",
    source: { kind: "user", quote: "each driver sees their orders" },
  }),
  point("P4", {
    statement: "Only own orders are visible.",
    resolution: "Filter by driver.",
    source: { kind: "assumption", questionId: "Q1" },
    impact: "medium",
  }),
  point("P5", {
    statement: "Sessions follow the factory rule.",
    resolution: "Server sessions.",
    source: { kind: "brain", layer: "factory", path: "brain/decisions/0003-auth.md" },
  }),
];

describe("renderers", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it.each([
    ["en", "## Assumptions we made"],
    ["es", "## Supuestos que asumimos"],
  ] as const)("renders a leak-free client plan in %s with its assumptions", (language, heading) => {
    const md = renderPlanClient({
      task: task(language),
      analysis: analysis(points),
      spec: fullSpec,
      language,
    });
    expect(md).toContain(heading);
    expect(md.split(heading)[1]).toContain("Only own orders are visible.: Filter by driver.");
    expect(findLeaksIn(md, { extraTerms: [FABLE, OPUS] })).toEqual([]);
    expect(md).not.toMatch(/P\d|brain|\$|assumption \(|Q1/);
  });

  it("omits the assumptions heading when there are none", () => {
    const md = renderPlanClient({
      task: task("en"),
      analysis: analysis(points.slice(0, 3)),
      spec: fullSpec,
      language: "en",
    });
    expect(md).not.toContain("Assumptions we made");
  });

  it("cites the exact path of every brain point in the internal plan", () => {
    const md = renderPlanInternal({
      task: task("en"),
      analysis: analysis(points),
      spec: fullSpec,
      planVersion: 1,
      reasons: ["unanswered_assumptions"],
      cost: { totalUsd: 1.5, supervisorUsd: 1.2, budgetUsd: 10 },
    });
    expect(md).toContain("Resolved with the brain: project: brain/decisions/0001-database.md");
    expect(md).toContain("Resolved with the brain: factory: brain/decisions/0003-auth.md");
    expect(md).toContain('You specified this: "each driver sees their orders"');
    expect(md).toContain("Factory standard: secure login");
    expect(md).toContain("| ⚠ P4 |");
    expect(md).toContain("Approval required: unanswered_assumptions");
    expect(md).toContain("- Supervisor: $1.2000");
  });

  it("renders the spec Markdown", () => {
    const md = renderSpecMarkdown(fullSpec);
    expect(md).toContain("# Spec for T-0001");
    expect(md).toContain("- I2 Increment 2 [AC2]: Build part 2");
  });

  it("builds a client questionnaire with no internal keys", () => {
    const internal: InternalQuestionnaire = {
      schemaVersion: 1,
      audience: "internal",
      taskId: "T-0001",
      round: 1,
      language: "en",
      questions: [question("Q1", ["P4"], { free_text: { label: "Details", hint: "Anything" } })],
      proposeClosing: true,
      closingNote: "You can close with the suggested answers.",
    };
    const client = toClientQuestionnaire(internal);
    expect(ClientQuestionnaireSchema.parse(client)).toEqual(client);
    const text = JSON.stringify(client);
    for (const key of ["internal_reason", "point_ids", "impact", "proposeClosing"]) {
      expect(text).not.toContain(key);
    }
    expect(findLeaksIn(client)).toEqual([]);
    expect(renderQuestionnaireText(internal)).toContain("Internal reason:");
  });

  it("refuses to write a client artifact with a brain path and writes nothing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apptoria-render-"));
    dirs.push(dir);
    const runLog = new FsRunLog({ runsDir: dir });
    const leaking = points.map((p, i) =>
      i === 2 ? { ...p, statement: "See brain/decisions/0004-client-app-stack.md" } : p,
    );
    const md = renderPlanClient({
      task: task("en"),
      analysis: analysis(leaking),
      spec: fullSpec,
      language: "en",
    });
    const deps = { runLog, internalTerms: [FABLE, OPUS, "anthropic"], now: () => new Date() };
    const ref = { tenantId: "local", taskId: "T-0001" };
    await expect(
      writeClientArtifact(deps, task("en"), "00-analysis/plan.md", md),
    ).rejects.toBeInstanceOf(LeakError);
    expect(await runLog.readText(ref, "00-analysis/plan.md")).toBeUndefined();
    expect(await runLog.list(ref, "manifest")).toEqual([]);
    const events = (await runLog.readText(ref, "events.jsonl")) ?? "";
    expect(events).toContain("brain_path");
  });

  it("blocks config model ids but lets the requester mention a model name", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apptoria-render-"));
    dirs.push(dir);
    const runLog = new FsRunLog({ runsDir: dir });
    const deps = { runLog, internalTerms: [FABLE, OPUS, "anthropic"], now: () => new Date() };
    const asker = { ...task("en"), description: "Integrate Claude into the support chat" };
    await writeClientArtifact(deps, asker, "00-analysis/plan.md", "We will integrate Claude.");
    await expect(
      writeClientArtifact(deps, asker, "00-analysis/plan.md", `Built with ${OPUS}`),
    ).rejects.toBeInstanceOf(LeakError);
  });
});
