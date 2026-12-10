import type { Spec, Task } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import { FakeAgentRunner } from "../../adapters/src/index.js";
import { guardFor, noToolsPolicy } from "../../hooks/src/index.js";
import {
  BUILDER_PROMPT_VERSION,
  builderCall,
  PLAN_PROMPT_VERSION,
  PREVIEW_CONVENTION,
  PREVIEW_NOTE_PROMPT_VERSION,
  type PreviewNoteOutput,
  planCall,
  previewNoteCall,
  runMachine,
  validatePlan,
  validatePreviewNote,
  WIRE_SCHEMAS,
} from "../src/index.js";
import { allowAll, analysis, brain, spec, task } from "./fixtures.js";

/** Milestone 6 tests A1 to A5. */

const threeSpec: Spec = {
  ...spec,
  acceptanceCriteria: [
    ...spec.acceptanceCriteria,
    { id: "AC3", text: "A driver can mark an order delivered.", checkedBy: "manual", pointIds: [] },
  ],
  increments: [
    ...spec.increments,
    { id: "I3", title: "Delivery", criteria: ["AC3"], usable: true },
  ],
};

const previewTask: Task = { ...task, previews: { mode: "per_milestone" } };
const [i1, i2, i3] = threeSpec.increments as [
  Spec["increments"][number],
  Spec["increments"][number],
  Spec["increments"][number],
];

const okNote: PreviewNoteOutput = {
  summary: "Drivers now see only their own orders.",
  steps: [
    {
      title: "Sign in as a driver",
      action: "Sign in with the first test driver and open the order list.",
      expected: "Only that driver's orders are listed.",
      criteria: ["AC2"],
    },
  ],
  limitations: ["Marking an order delivered comes later."],
};

const validateOk = (output: PreviewNoteOutput) =>
  validatePreviewNote(output, { increment: i2, builtBefore: [i1], maxSteps: 8 });

function noteCall(overrides: Partial<Parameters<typeof previewNoteCall>[0]> = {}) {
  return previewNoteCall({
    task: previewTask,
    spec: threeSpec,
    increment: i2,
    builtBefore: [i1],
    notBuilt: [i3],
    sampleData: "seed_script",
    previewMd: "Test users: driver1 (driver), admin1 (admin).",
    limits: { maxSteps: 8 },
    cwd: "/ws",
    guard: guardFor(noToolsPolicy()),
    validate: validateOk,
    ...overrides,
  });
}

function systemText(c: { systemPrompt: { kind: string } }): string {
  const sp = c.systemPrompt as
    | { kind: "custom"; text: string }
    | { kind: "coding_agent"; append: string };
  return sp.kind === "custom" ? sp.text : sp.append;
}

describe("previewNoteCall (A1)", () => {
  it("has no tools, no tool server, the preview_note step, and the registered wire schema", () => {
    const c = noteCall();
    expect(c.machine).toBe("previewNote");
    expect(c.step).toBe("preview_note");
    expect(c.incrementId).toBe("I2");
    expect(c.tools).toEqual([]);
    expect(c.toolServers ?? []).toEqual([]);
    expect(c.additionalDirectories).toBeUndefined();
    expect(c.wireSchema).toBe(WIRE_SCHEMAS.previewNote);
    expect(c.promptVersion).toBe(PREVIEW_NOTE_PROMPT_VERSION);
    expect(c.systemPrompt.kind).toBe("custom");
  });

  it("holds the criteria texts, the built increment, and the titles not built yet", () => {
    const c = noteCall();
    expect(c.prompt).toContain("increment I2");
    expect(c.prompt).toContain("A driver sees only their own orders.");
    expect(c.prompt).toContain("The list shows only today's orders.");
    expect(c.prompt).toContain('"Delivery"');
    expect(c.prompt).toContain("Test users: driver1 (driver), admin1 (admin).");
    expect(c.prompt).toContain("Give at most 8 steps.");
    expect(c.prompt).toContain("fictional sample data");
  });

  it("holds no absolute path and no brain text", () => {
    const c = noteCall({ cwd: "/home/operator/apptoria/worktrees/local/demo/T-0001-P2" });
    const all = `${systemText(c)}\n${c.prompt}`;
    expect(all).not.toContain("/home/operator");
    expect(all).not.toContain("/ws");
    expect(all).not.toContain("<brain>");
    expect(all).not.toContain("brain/");
    expect(all).not.toContain(brain.core[0]?.text ?? "unused");
    expect(all).toContain("<rules>");
  });

  it("says when nothing was built before and nothing is left, and writes in the task language", () => {
    const c = noteCall({
      task: { ...previewTask, language: "es" },
      increment: i1,
      builtBefore: [],
      notBuilt: [],
      sampleData: "none",
    });
    expect(c.prompt).toContain("No increment was built before this one.");
    expect(c.prompt).toContain("Every planned increment is in this preview.");
    expect(c.prompt).toContain("no sample data");
    expect(systemText(c)).toContain("Write in Spanish");
  });
});

describe("validatePreviewNote (A2)", () => {
  const step = okNote.steps[0] as PreviewNoteOutput["steps"][number];
  const with_ = (patch: Partial<PreviewNoteOutput>) => validateOk({ ...okNote, ...patch });
  const withStep = (patch: Partial<typeof step>) => with_({ steps: [{ ...step, ...patch }] });

  it("accepts a good note and an empty limitations list", () => {
    expect(validateOk(okNote)).toEqual([]);
    expect(with_({ limitations: [] })).toEqual([]);
    expect(withStep({ criteria: ["AC1", "AC2"] })).toEqual([]);
  });

  it("rejects no step and more steps than the limit", () => {
    expect(with_({ steps: [] })).toEqual(["steps must have at least one step"]);
    expect(with_({ steps: Array(9).fill(step) })).toEqual(["steps has 9 entries; give at most 8"]);
  });

  it("rejects a long summary, title, action, and expected line", () => {
    expect(with_({ summary: "x".repeat(401) })).toEqual([
      "summary has 401 characters; keep it to 400 or fewer",
    ]);
    expect(withStep({ title: "x".repeat(81) })).toEqual([
      "steps[0].title has 81 characters; keep it to 80 or fewer",
    ]);
    expect(withStep({ action: "x".repeat(301) })).toEqual([
      "steps[0].action has 301 characters; keep it to 300 or fewer",
    ]);
    expect(withStep({ expected: "x".repeat(301) })).toEqual([
      "steps[0].expected has 301 characters; keep it to 300 or fewer",
    ]);
  });

  it("rejects too many limitations and a long one", () => {
    expect(with_({ limitations: Array(7).fill("Later.") })).toEqual([
      "limitations has 7 entries; give at most 6",
    ]);
    expect(with_({ limitations: ["x".repeat(201)] })).toEqual([
      "limitations[0] has 201 characters; keep it to 200 or fewer",
    ]);
  });

  it("rejects a criterion of an increment not built yet or unknown", () => {
    expect(withStep({ criteria: ["AC3"] })).toEqual([
      "steps[0].criteria names AC3, which is not a criterion of this increment or of one built before",
    ]);
  });

  it("rejects a URL, a file path, and a shell prompt", () => {
    expect(withStep({ action: "Open http://localhost:4300 in the browser." })).toEqual([
      "steps[0].action holds a URL; write no URL",
    ]);
    expect(withStep({ action: "Edit src/app/page.tsx and reload." })).toEqual([
      "steps[0].action holds a file path; write no file name",
    ]);
    expect(withStep({ action: "$ npm run seed:preview" })).toEqual([
      "steps[0].action holds a command; write no command",
    ]);
    expect(withStep({ action: "Pick and/or. Then sign in." })).toEqual([]);
  });

  it("rejects a leak with the task's leak options", () => {
    const errors = validatePreviewNote(
      { ...okNote, summary: "Written by claude-sonnet-5-5 for you." },
      {
        increment: i2,
        builtBefore: [i1],
        maxSteps: 8,
        leakOptions: { extraTerms: ["claude-sonnet-5-5", "anthropic"] },
      },
    );
    expect(errors.length).toBeGreaterThan(0);
    for (const e of errors) {
      expect(e).toMatch(/^summary is for the requester and must not contain internal details/);
    }
  });

  const ctx = (runner: FakeAgentRunner) => ({
    runner,
    config: factoryConfig,
    task: previewTask,
    remainingBudgetUsd: 5,
  });

  it("is retried once through runMachine with the fake engine, with the errors as feedback", async () => {
    const runner = FakeAgentRunner.fromScript({ previewNote: [{ ...okNote, steps: [] }, okNote] });
    const result = await runMachine(ctx(runner), noteCall());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output).toEqual(okNote);
    expect(runner.requests).toHaveLength(2);
    expect(runner.requests[1]?.prompt).toContain("- steps must have at least one step");
    expect(result.metas.map((m) => m.step)).toEqual(["preview_note", "preview_note"]);
  });

  it("fails with cause model_output after a second rejection", async () => {
    const runner = FakeAgentRunner.fromScript({
      previewNote: [
        { ...okNote, steps: [] },
        { ...okNote, summary: "Open https://example.com to try it." },
      ],
    });
    const result = await runMachine(ctx(runner), noteCall());
    expect(result).toMatchObject({ ok: false, cause: "model_output" });
    expect(runner.requests).toHaveLength(2);
  });

  it("trims an over-long summary and list instead of rejecting it (milestone 8 item 21)", async () => {
    const runner = FakeAgentRunner.fromScript({
      previewNote: [
        {
          ...okNote,
          summary: "word ".repeat(120),
          limitations: Array.from({ length: 9 }, (_, i) => `Limitation ${i + 1}.`),
        },
      ],
    });
    const result = await runMachine(ctx(runner), noteCall());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.output.summary.length).toBeLessThanOrEqual(400);
    expect(result.output.summary.endsWith("...")).toBe(true);
    expect(result.output.limitations).toHaveLength(6);
    expect(result.trimmed).toEqual([
      { field: "limitations", originalLength: 9, limit: 6 },
      { field: "summary", originalLength: 600, limit: 400 },
    ]);
    expect(runner.requests).toHaveLength(1);
  });

  it("sends the factory config of the note: no tools", async () => {
    const runner = FakeAgentRunner.fromScript({ previewNote: [okNote] });
    await runMachine(ctx(runner), noteCall());
    expect(runner.requests[0]).toMatchObject({ machine: "previewNote", tools: [] });
    expect(runner.requests[0]?.toolServers ?? []).toEqual([]);
  });
});

const noErrors = async () => [];

function plan(overrides: Partial<Parameters<typeof planCall>[0]> = {}) {
  return planCall({
    task,
    analysis: analysis(),
    history: [],
    brain,
    cwd: "/ws",
    factoryBrainDir: "/factory/brain",
    guard: allowAll,
    tools: ["Read"],
    validate: noErrors,
    ...overrides,
  });
}

describe("plan prompt with previews (A3)", () => {
  it("holds the built-increments block only when built increments are given", () => {
    expect(plan().prompt).not.toContain("<built_increments>");
    const c = plan({
      built: { increments: [i1], criteria: [threeSpec.acceptanceCriteria[0] as never] },
    });
    expect(c.prompt).toContain("These increments are already built and verified.");
    expect(c.prompt).toContain("<built_increments>");
    expect(c.prompt).toContain('"title": "Order list"');
    expect(c.prompt).toContain("The list shows only today's orders.");
    expect(plan({ built: { increments: [], criteria: [] } }).prompt).not.toContain(
      "<built_increments>",
    );
  });

  it("holds the previews sentence only when the task has previews on", () => {
    expect(plan().prompt).not.toContain("This task has previews");
    const c = plan({ task: previewTask });
    expect(c.prompt).toContain("This task has previews");
    expect(c.prompt).toContain("PREVIEW.md");
    expect(c.promptVersion).toBe(PLAN_PROMPT_VERSION);
  });

  const output = {
    ...threeSpec,
    language: "en" as const,
  };
  const { schemaVersion: _v, taskId: _t, ...planOutput } = output;
  const frozen = { increments: [i1, i2], criteria: spec.acceptanceCriteria };
  const brainExists = async () => true;

  it("returns the frozen problems as errors", async () => {
    expect(await validatePlan(planOutput, { brainExists, frozen })).toEqual([]);
    const renamed = {
      ...planOutput,
      increments: [{ ...i1, title: "Orders" }, i2, i3],
    };
    expect(await validatePlan(renamed, { brainExists, frozen })).toEqual([
      'built increment I1 has another title; keep "Order list"',
    ]);
    const reworded = {
      ...planOutput,
      acceptanceCriteria: planOutput.acceptanceCriteria.map((c) =>
        c.id === "AC2" ? { ...c, text: "Drivers see all orders." } : c,
      ),
    };
    expect(await validatePlan(reworded, { brainExists, frozen })).toEqual([
      "criterion AC2 of a built increment was reworded; keep its text",
    ]);
    expect(await validatePlan(renamed, { brainExists })).toEqual([]);
  });
});

describe("builder prompt with previews (A4)", () => {
  const input = {
    task: previewTask,
    spec: threeSpec,
    unit: { kind: "increment" as const, index: 0 },
    attempt: 1,
    verifyCommands: { test: "pnpm test" },
    cwd: "/ws",
    guard: allowAll,
    tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
  };

  it("holds the preview convention for an increment unit of a task with previews on", () => {
    const c = builderCall(input);
    expect(c.prompt).toContain(PREVIEW_CONVENTION);
    expect(c.prompt).toContain("If these already exist, keep them working.");
    expect(c.promptVersion).toBe(BUILDER_PROMPT_VERSION);
  });

  it("leaves it out for a fix unit and with previews off", () => {
    const fix = builderCall({
      ...input,
      unit: { kind: "fix", round: 1, changes: [{ source: "operator", instruction: "Fix it." }] },
    });
    expect(fix.prompt).not.toContain("This task has previews");
    const off = builderCall({ ...input, task });
    expect(off.prompt).not.toContain("This task has previews");
  });
});

describe("prompt snapshots (A5)", () => {
  it("has its own prompt version for the note", () => {
    expect(PREVIEW_NOTE_PROMPT_VERSION).toMatch(/^[0-9a-f]{12}$/);
    expect(
      new Set([PREVIEW_NOTE_PROMPT_VERSION, PLAN_PROMPT_VERSION, BUILDER_PROMPT_VERSION]).size,
    ).toBe(3);
  });

  it("matches the note snapshot (update the snapshot and expect a new version on purpose)", () => {
    const c = noteCall();
    expect({
      promptVersion: c.promptVersion,
      system: systemText(c),
      prompt: c.prompt,
    }).toMatchSnapshot();
  });

  it("matches the plan snapshot with previews and built increments", () => {
    const c = plan({
      task: previewTask,
      built: { increments: [i1], criteria: [threeSpec.acceptanceCriteria[0] as never] },
    });
    expect({ promptVersion: c.promptVersion, prompt: c.prompt }).toMatchSnapshot();
  });

  it("matches the builder snapshot with the preview convention", () => {
    const c = builderCall({
      task: previewTask,
      spec: threeSpec,
      unit: { kind: "increment", index: 1 },
      attempt: 1,
      verifyCommands: { test: "pnpm test" },
      cwd: "/ws",
      guard: allowAll,
      tools: ["Read"],
    });
    expect({ promptVersion: c.promptVersion, prompt: c.prompt }).toMatchSnapshot();
  });
});
