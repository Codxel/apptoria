import { describe, expect, it } from "vitest";
import {
  ANALYZE_PROMPT_VERSION,
  type AnalysisRound,
  APPROVER_PROMPT_VERSION,
  analyzeCall,
  BRAIN_WRITER_PROMPT_VERSION,
  BUILDER_PROMPT_VERSION,
  builderCall,
  NORMALIZER_PROMPT_VERSION,
  normalizerCall,
  PLAN_PROMPT_VERSION,
  PREVIEW_NOTE_PROMPT_VERSION,
  planCall,
  promptVersion,
  REVIEWER_PROMPT_VERSION,
  RISK_CLASSIFIER_PROMPT_VERSION,
  renderBrainContext,
  SCOPE_PROMPT_VERSION,
  SUPERVISOR_BRAIN_TOOLS,
} from "../src/index.js";
import { allowAll, analysis, analysisWithQuestion, brain, spec, task } from "./fixtures.js";

const noErrors = async () => [];

function analyze(round: number, history: AnalysisRound[] = [], pendingFeedback?: string) {
  return analyzeCall({
    task,
    round,
    history,
    ...(pendingFeedback !== undefined ? { pendingFeedback } : {}),
    brain,
    cwd: "/ws",
    factoryBrainDir: "/factory/brain",
    guard: allowAll,
    tools: ["Read", "Glob", "Grep"],
    validate: noErrors,
  });
}

function systemText(call: { systemPrompt: { kind: string } }): string {
  const sp = call.systemPrompt as
    | { kind: "custom"; text: string }
    | { kind: "coding_agent"; append: string };
  return sp.kind === "custom" ? sp.text : sp.append;
}

describe("promptVersion", () => {
  it("is 12 hex characters and changes when the template changes", () => {
    expect(promptVersion("template a")).toMatch(/^[0-9a-f]{12}$/);
    expect(promptVersion("template a")).toBe(promptVersion("template a"));
    expect(promptVersion("template a")).not.toBe(promptVersion("template b"));
  });

  it("gives every prompt its own version", () => {
    const versions = [
      NORMALIZER_PROMPT_VERSION,
      ANALYZE_PROMPT_VERSION,
      PLAN_PROMPT_VERSION,
      BUILDER_PROMPT_VERSION,
      REVIEWER_PROMPT_VERSION,
      APPROVER_PROMPT_VERSION,
      SCOPE_PROMPT_VERSION,
      RISK_CLASSIFIER_PROMPT_VERSION,
      BRAIN_WRITER_PROMPT_VERSION,
      PREVIEW_NOTE_PROMPT_VERSION,
    ];
    for (const v of versions) expect(v).toMatch(/^[0-9a-f]{12}$/);
    expect(new Set(versions).size).toBe(10);
  });
});

describe("renderBrainContext", () => {
  it("renders core texts, the decisions index, and other paths per layer", () => {
    const text = renderBrainContext(brain);
    expect(text.startsWith("<brain>")).toBe(true);
    expect(text).toContain("### factory: brain/security.md\n# Security");
    expect(text).toContain(
      "factory | brain/decisions/0004-client-app-stack.md | proposed | stack, clients | Default stack for web apps: Default for web apps: Next.js + TypeScript + Postgres + Tailwind.",
    );
    expect(text).toContain("project | brain/product.md");
    expect(text).toContain("except the factory brain/security.md");
    expect(text).toContain("Open an entry with Read");
    expect(text).not.toContain("brain_search");
  });

  it("inlines only the chosen core files and lists the others by path", () => {
    const text = renderBrainContext(brain, { coreFiles: ["conventions.md"] });
    expect(text).not.toContain("### factory: brain/security.md");
    expect(text).toContain("factory | brain/security.md");
    expect(text).toContain("### factory: brain/conventions.md");
  });

  it("points at the brain tools instead of Read when the agent has them", () => {
    const text = renderBrainContext(brain, { tools: true });
    expect(text).toContain("Search the brain with brain_search and open an entry with brain_read");
    expect(text).not.toContain("Open an entry with Read");
    expect(text).not.toContain("additional directory");
    expect(text).toContain("### factory: brain/security.md\n# Security");
  });
});

describe("normalizer prompt", () => {
  it("has no tools and embeds the raw text", () => {
    const call = normalizerCall({ text: "quiero un login $&", cwd: "/ws", guard: allowAll });
    expect(call.tools).toEqual([]);
    expect(call.machine).toBe("normalizer");
    expect(call.prompt).toContain("quiero un login $&");
    expect(systemText(call)).toContain("at most 80 characters");
    expect(systemText(call)).toContain("Do not add requirements");
  });
});

describe("supervisor analyze prompt", () => {
  it("contains the three ask conditions, the source priority, and the client-safe rule", () => {
    const call = analyze(1);
    const system = systemText(call);
    expect(system).toContain(
      "The requester, the brain, and the factory standards do not resolve it.",
    );
    expect(system).toContain(
      "The answer changes what gets built (data, screens, permissions, integrations, cost, or timeline).",
    );
    expect(system).toContain("Getting it wrong is expensive to fix later.");
    expect(system.indexOf("- user:")).toBeLessThan(system.indexOf("- brain:"));
    expect(system.indexOf("- brain:")).toBeLessThan(system.indexOf("- standard:"));
    expect(system.indexOf("- standard:")).toBeLessThan(system.indexOf("- assumption:"));
    expect(system.indexOf("- assumption:")).toBeLessThan(system.indexOf("- question:"));
    expect(system).toContain("write them in English (the task language)");
    expect(system).toContain("bilingual-es-en");
    expect(call).toMatchObject({
      machine: "supervisor",
      mode: "analyze",
      step: "analyze",
      round: 1,
      additionalDirectories: ["/factory/brain"],
      promptVersion: ANALYZE_PROMPT_VERSION,
    });
  });

  it("points at the brain tools and passes the server only when it is given", () => {
    const plain = analyze(1);
    expect("toolServers" in plain).toBe(false);
    expect(systemText(plain)).not.toContain("brain_search");
    const server = { name: "brain", tools: [] };
    const withTools = analyzeCall({
      task,
      round: 1,
      history: [],
      brain,
      cwd: "/ws",
      factoryBrainDir: "/factory/brain",
      guard: allowAll,
      tools: ["Read", "Glob", "Grep"],
      toolServers: [server],
      validate: noErrors,
    });
    expect(withTools.toolServers).toEqual([server]);
    expect(systemText(withTools)).toContain(SUPERVISOR_BRAIN_TOOLS);
    expect(withTools.additionalDirectories).toEqual(["/factory/brain"]);
    const plan = planCall({
      task,
      analysis: analysis(),
      history: [],
      brain,
      cwd: "/ws",
      factoryBrainDir: "/factory/brain",
      guard: allowAll,
      tools: ["Read", "Glob", "Grep"],
      toolServers: [server],
      validate: noErrors,
    });
    expect(plan.toolServers).toEqual([server]);
    expect(systemText(plan)).toContain("brain_read");
  });

  it("writes client-facing fields in the task language", () => {
    const call = analyzeCall({
      task: { ...task, language: "es" },
      round: 1,
      history: [],
      brain,
      cwd: "/ws",
      factoryBrainDir: "/factory/brain",
      guard: allowAll,
      tools: [],
      validate: noErrors,
    });
    expect(systemText(call)).toContain("write them in Spanish (the task language)");
    expect(call.prompt).toContain("Write the client-facing fields in Spanish.");
  });

  it("includes the round 3 closing rule from round 3 on only", () => {
    expect(systemText(analyze(1))).not.toContain("proposeClosing to true");
    expect(systemText(analyze(2))).not.toContain("proposeClosing to true");
    expect(systemText(analyze(3))).toContain("This is round 3 or later");
    expect(systemText(analyze(4))).toContain("proposeClosing to true");
  });

  it("contains the brain index paths", () => {
    const system = systemText(analyze(1));
    expect(system).toContain("brain/decisions/0004-client-app-stack.md");
    expect(system).toContain("brain/product.md");
  });

  it("contains earlier answers, unanswered questions, the next question id, and feedback", () => {
    const history: AnalysisRound[] = [
      {
        round: 1,
        output: analysisWithQuestion(),
        answers: [
          {
            id: "Q1",
            selection: ["b"],
            free_text: "Supervisors see all orders in their zone.",
            answered_by: "operator",
          },
        ],
        unanswered: [],
      },
      {
        round: 2,
        output: analysis({
          questions: [
            {
              ...analysisWithQuestion().questions[0],
              id: "Q2",
              question: "Do drivers need offline access?",
            } as never,
          ],
        }),
        answers: [],
        unanswered: ["Q2"],
      },
    ];
    const call = analyze(3, history, "Also export to CSV.");
    expect(call.prompt).toContain("analysis round 3");
    expect(call.prompt).toContain("Supervisors see all orders in their zone.");
    expect(call.prompt).toContain("Do drivers need offline access?");
    expect(call.prompt).toContain("left unanswered");
    expect(call.prompt).toContain("New questions start at Q3.");
    expect(call.prompt).toContain("Also export to CSV.");
    expect(call.prompt).toContain(task.description);
  });
});

describe("supervisor plan prompt", () => {
  it("embeds the analysis and the plan instructions", () => {
    const call = planCall({
      task,
      analysis: analysis(),
      history: [],
      brain,
      cwd: "/ws",
      factoryBrainDir: "/factory/brain",
      guard: allowAll,
      tools: ["Read"],
      validate: noErrors,
    });
    expect(call).toMatchObject({ mode: "plan", step: "plan", promptVersion: PLAN_PROMPT_VERSION });
    expect(call.prompt).toContain("A list of orders for drivers.");
    const system = systemText(call);
    expect(system).toContain("Every criterion belongs to at least one increment.");
    expect(system).toContain("Small tasks get exactly one increment.");
    expect(system).toContain("brain/decisions/0004-client-app-stack.md");
  });
});

describe("builder prompt", () => {
  const input = {
    task,
    spec,
    unit: { kind: "increment" as const, index: 1 },
    attempt: 2,
    verifyCommands: { lint: "pnpm run lint", types: "pnpm exec tsc --noEmit", test: "pnpm test" },
    cwd: "/ws",
    guard: allowAll,
    tools: ["Read", "Write", "Edit", "Glob", "Grep", "Bash"],
  };

  it("uses the coding agent preset with TDD, commit, and safety rules", () => {
    const call = builderCall({ ...input, brain, env: { GIT_AUTHOR_NAME: "ApptorIA Builder" } });
    expect(call.systemPrompt.kind).toBe("coding_agent");
    const append = systemText(call);
    expect(append).toContain("TDD");
    expect(append).toContain("`feat: add order list`");
    expect(append).not.toContain("feat(T-0001)");
    expect(append).toContain("no trailers (no Co-Authored-By");
    expect(append).toContain("Product files never carry the task id");
    expect(append).toContain("Never push, merge");
    expect(append).toContain("default branch");
    expect(append).toContain("before you finish");
    expect(append).toContain("`pnpm run lint`");
    expect(append).toContain("`pnpm exec tsc --noEmit`");
    expect(append).toContain("`pnpm test`");
    expect(append).toContain("<brain>");
    expect(call).toMatchObject({
      machine: "builder",
      step: "build",
      incrementId: "I2",
      env: { GIT_AUTHOR_NAME: "ApptorIA Builder" },
      promptVersion: BUILDER_PROMPT_VERSION,
    });
  });

  it("describes the current increment and the done ones", () => {
    const call = builderCall(input);
    expect(call.prompt).toContain("Implement increment I2");
    expect(call.prompt).toContain("A driver sees only their own orders.");
    expect(call.prompt).toContain("done_increments");
    expect(call.prompt).not.toContain("<ci_failure>");
  });

  it("contains the CI tail and operator instructions on a retry", () => {
    const call = builderCall({
      ...input,
      ciFailure: { summary: "test failed (exit 1)", tail: "FAIL src/orders.test.ts > AC2" },
      operatorInstructions: "Use the existing session helper.",
    });
    expect(call.prompt).toContain("FAIL src/orders.test.ts > AC2");
    expect(call.prompt).toContain("test failed (exit 1)");
    expect(call.prompt).toContain("do not weaken or delete tests");
    expect(call.prompt).toContain("Use the existing session helper.");
  });

  it("rejects an increment index out of range", () => {
    expect(() => builderCall({ ...input, unit: { kind: "increment", index: 5 } })).toThrow(
      /out of range/,
    );
  });
});
