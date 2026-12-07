import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import {
  appendUnderHeading,
  assessBrainEntry,
  assessBrainFiles,
  BRAIN_GATE_BLOCKERS,
  type BrainChangeDecision,
  BrainDecisionSchema,
  type BrainGateCheck,
  BrainGateCheckSchema,
  BrainProposalSchema,
  brainBranchName,
  brainCommitMessage,
  brainGateAllows,
  brainGateClearsHead,
  brainGateTexts,
  brainMergeMessage,
  brainPromoteCommands,
  brainRevertCommitMessage,
  brainRevertMergeMessage,
  brainSlug,
  brainWorkspaceId,
  decideBrainGate,
  ENTRY_KINDS,
  formatAnswerQuote,
  LEARNING_DEFAULTS,
  LearningSchema,
  learningSettings,
  materializeEntries,
  type ProposedEntry,
  ProposedEntrySchema,
  parseDecision,
  parseLesson,
  removeLine,
  renderDecision,
  renderLesson,
  setStatusLine,
  withdrawnStatus,
} from "../src/brain-change.js";
import { assertClientSafe, findLeaks } from "../src/leak-filter.js";
import type { BrainEntry } from "../src/ports.js";
import { assessRiskByRules } from "../src/risk-rules.js";

const NOW = "2026-12-07T05:10:56.873Z";

function entry(over: Partial<ProposedEntry> = {}): ProposedEntry {
  return {
    id: "E1",
    layer: "project",
    kind: "lesson",
    title: "Run the tests with the test script",
    tags: ["tests"],
    context: "The builder called the test runner through npx and was refused.",
    statement: 'Run the tests with "npm test". Do not call the test runner through npx.',
    consequences: "",
    appliesTo: ["builder"],
    evidence: [{ kind: "failure", ref: "T-0001#1" }],
    quotes: [],
    level: "auto",
    levelReason: "a project lesson is guidance only",
    status: "pending_apply",
    ...over,
  };
}

const decision = (over: Partial<ProposedEntry> = {}) =>
  entry({
    kind: "decision",
    title: "Notes are stored in one JSON file",
    tags: ["storage", "data"],
    context: "The app needs to keep notes between runs.",
    statement: "Notes are stored in one JSON file under data/.",
    consequences: "No database is needed for notes.",
    appliesTo: ["all"],
    evidence: [{ kind: "answer", ref: "R1/Q1" }],
    quotes: [
      formatAnswerQuote({
        question: "¿Dónde se guardan las notas?",
        answer: "En un archivo JSON",
        answeredBy: "operator",
      }),
    ],
    level: "approval",
    status: "pending_approval",
    ...over,
  });

const file = (
  path: string,
  text: string,
  layer: "project" | "factory" = "project",
): BrainEntry => ({
  layer,
  path,
  title: "",
  tags: [],
  text,
});

const lessonText = (
  title: string,
  date: string,
  opts: { status?: string; trigger?: string } = {},
) =>
  renderLesson({
    title,
    date,
    taskId: "T-0001",
    layer: "project",
    appliesTo: ["builder"],
    tags: [],
    ...(opts.trigger ? { trigger: opts.trigger } : {}),
    context: "",
    statement: `Guidance about ${title}.`,
    evidence: ["x"],
  }).replace("- Status: active", `- Status: ${opts.status ?? "active"}`);

const OPTS = {
  taskId: "T-0007",
  date: "2026-12-07",
  maxActiveLessons: 60,
  actor: "operator",
} as const;

describe("assessBrainEntry and assessBrainFiles (K4)", () => {
  it("follows the entry table of design 3.4", () => {
    expect(assessBrainEntry({ layer: "project", kind: "lesson" }).level).toBe("auto");
    expect(assessBrainEntry({ layer: "project", kind: "glossary_term" }).level).toBe("auto");
    expect(assessBrainEntry({ layer: "project", kind: "decision" }).level).toBe("approval");
    expect(assessBrainEntry({ layer: "project", kind: "convention" }).level).toBe("approval");
    for (const kind of ENTRY_KINDS) {
      expect(assessBrainEntry({ layer: "factory", kind }).level).toBe("approval");
      expect(
        assessBrainEntry({ layer: "project", kind, supersedes: "brain/lessons/x.md" }).level,
      ).toBe("approval");
    }
  });

  it("follows the file table of design 3.4", () => {
    const one = (path: string, op: "add" | "status_line" | "append" | "delete") =>
      assessBrainFiles([{ path, op }]);
    expect(one("brain/lessons/2026-12-07-T-0001-x.md", "add")).toEqual({
      level: "auto",
      notAllowed: [],
    });
    expect(one("brain/lessons/a.md", "status_line").level).toBe("auto");
    expect(one("brain/glossary.md", "append").level).toBe("auto");
    expect(one("brain/decisions/0002-x.md", "add").level).toBe("approval");
    expect(one("brain/decisions/0001-x.md", "status_line").level).toBe("approval");
    expect(one("brain/conventions.md", "append").level).toBe("approval");
    for (const [path, op] of [
      ["brain/security.md", "append"],
      ["brain/factory.json", "add"],
      ["brain/product.md", "append"],
      ["brain/architecture.md", "append"],
      ["brain/ui.md", "append"],
      ["brain/README.md", "append"],
      ["src/index.ts", "add"],
      ["README.md", "add"],
      ["brain/lessons/a.md", "delete"],
      ["brain/lessons/../security.md", "add"],
      ["brain/lessons/a.txt", "add"],
      ["brain/Security.md", "append"],
      ["brain/lessons/nested/a.md", "add"],
      ["brain/notes.md", "add"],
    ] as const) {
      expect(one(path, op).notAllowed, `${path} ${op}`).toEqual([path]);
    }
    const mixed = assessBrainFiles([
      { path: "brain/lessons/a.md", op: "add" },
      { path: "brain/decisions/0003-y.md", op: "add" },
    ]);
    expect(mixed.level).toBe("approval");
  });

  it("never makes a path that risk rule H5 matches automatic (superset of H5)", () => {
    const samples = [
      "brain/decisions/0001-x.md",
      "brain/DECISIONS/0002-y.md",
      "brain/decisions/sub/0003.md",
      "brain/security.md",
      "brain/SECURITY.md",
      "brain/factory.json",
      "brain/Factory.json",
    ];
    for (const path of samples) {
      const rules = assessRiskByRules({
        files: [{ path, status: "added", additions: 1, deletions: 0, binary: false }],
        addedLines: {},
        manifests: [],
        sensitiveAreas: [],
        waivedFindings: 0,
        criticalGlobs: [],
        thresholds: { mediumLines: 400, mediumFiles: 15 },
      });
      expect(
        rules.hits.some((h) => h.rule === "H5"),
        path,
      ).toBe(true);
      for (const op of ["add", "status_line", "append"] as const) {
        const r = assessBrainFiles([{ path, op }]);
        expect(r.level === "auto" && r.notAllowed.length === 0, `${path} ${op}`).toBe(false);
      }
    }
  });
});

function gateCheck(over: Partial<BrainGateCheck> = {}): BrainGateCheck {
  const blockers = over.blockers ?? [];
  const conclusion = blockers.length === 0 ? "success" : "action_required";
  return BrainGateCheckSchema.parse({
    schemaVersion: 1,
    name: "brain-gate",
    taskId: "T-0001",
    tenantId: "local",
    projectId: "shop",
    headSha: "abc",
    baseBranch: "main",
    entryIds: ["E1"],
    files: ["brain/lessons/a.md"],
    status: "completed",
    conclusion,
    blockers,
    ...brainGateTexts({ conclusion, blockers }),
    completedAt: NOW,
    ...over,
  });
}

function opDecision(over: Partial<BrainChangeDecision> = {}): BrainChangeDecision {
  return BrainDecisionSchema.parse({
    schemaVersion: 1,
    taskId: "T-0001",
    decision: "approved",
    decidedBy: "operator",
    role: "operator",
    decidedAt: NOW,
    entryIds: ["E1"],
    headSha: "abc",
    ...over,
  });
}

describe("decideBrainGate and brainGateAllows (K5)", () => {
  it("succeeds only for allowed automatic files with applying on", () => {
    const lesson = [{ path: "brain/lessons/a.md", op: "add" as const }];
    expect(decideBrainGate({ files: lesson, autoApply: true })).toEqual({
      conclusion: "success",
      blockers: [],
    });
    expect(decideBrainGate({ files: lesson, autoApply: false }).blockers).toEqual([
      "auto_apply_off",
    ]);
    expect(
      decideBrainGate({
        files: [{ path: "brain/decisions/0002-x.md", op: "add" }],
        autoApply: true,
      }).blockers,
    ).toEqual(["needs_approval"]);
    expect(
      decideBrainGate({
        files: [
          { path: "brain/security.md", op: "append" },
          { path: "brain/decisions/0002-x.md", op: "add" },
        ],
        autoApply: false,
      }).blockers,
    ).toEqual(["path_not_allowed", "needs_approval", "auto_apply_off"]);
  });

  it("reports limit for too many lessons, decisions, or learned conventions", () => {
    const lessons = [1, 2, 3, 4].map((n) => ({
      path: `brain/lessons/${n}.md`,
      op: "add" as const,
    }));
    expect(decideBrainGate({ files: lessons, autoApply: true }).blockers).toEqual(["limit"]);
    const conventions = `# Conventions\n\n## Learned conventions\n\n${Array.from({ length: 21 }, (_, i) => `- Rule ${i} (T-0001)`).join("\n")}\n`;
    expect(
      decideBrainGate({
        files: [{ path: "brain/conventions.md", op: "append", text: conventions }],
        autoApply: true,
      }).blockers,
    ).toEqual(["needs_approval", "limit"]);
  });

  it("lets the factory apply only a successful check of the same head", () => {
    expect(brainGateAllows({ headSha: "abc", actor: "factory", check: gateCheck() })).toEqual({
      allowed: true,
    });
    expect(brainGateAllows({ headSha: "abc", actor: "factory" }).allowed).toBe(false);
    expect(brainGateAllows({ headSha: "zzz", actor: "factory", check: gateCheck() }).allowed).toBe(
      false,
    );
    const needs = gateCheck({ blockers: ["needs_approval"] });
    expect(brainGateAllows({ headSha: "abc", actor: "factory", check: needs }).allowed).toBe(false);
  });

  it("lets the Operator clear needs_approval and auto_apply_off for the same head only", () => {
    const needs = gateCheck({ blockers: ["needs_approval", "auto_apply_off"] });
    expect(
      brainGateAllows({ headSha: "abc", actor: "operator", check: needs, decision: opDecision() })
        .allowed,
    ).toBe(true);
    expect(
      brainGateAllows({
        headSha: "abc",
        actor: "operator",
        check: needs,
        decision: opDecision({ decision: "reverted" }),
      }).allowed,
    ).toBe(true);
    expect(
      brainGateAllows({
        headSha: "abc",
        actor: "operator",
        check: needs,
        decision: opDecision({ headSha: "other" }),
      }).allowed,
    ).toBe(false);
    expect(
      brainGateAllows({
        headSha: "abc",
        actor: "operator",
        check: needs,
        decision: opDecision({ decision: "rejected" }),
      }).allowed,
    ).toBe(false);
    expect(brainGateAllows({ headSha: "abc", actor: "operator", check: needs }).allowed).toBe(
      false,
    );
  });

  it("never overrides path_not_allowed or limit with an approval", () => {
    for (const blocker of ["path_not_allowed", "limit"] as const) {
      const check = gateCheck({ blockers: ["needs_approval", blocker] });
      const r = brainGateAllows({
        headSha: "abc",
        actor: "operator",
        check,
        decision: opDecision(),
      });
      expect(r.allowed).toBe(false);
    }
  });

  it("clears a head for either actor (the merge hook)", () => {
    expect(brainGateClearsHead({ headSha: "abc", check: gateCheck() }).allowed).toBe(true);
    const needs = gateCheck({ blockers: ["needs_approval"] });
    expect(brainGateClearsHead({ headSha: "abc", check: needs }).allowed).toBe(false);
    expect(
      brainGateClearsHead({ headSha: "abc", check: needs, decision: opDecision() }).allowed,
    ).toBe(true);
  });

  it("refuses a check whose conclusion disagrees with its blockers", () => {
    expect(() => gateCheck({ conclusion: "success", blockers: ["limit"] })).toThrow();
  });
});

describe("schemas (K6)", () => {
  it("rejects auto_applied by the Operator and approved by the factory", () => {
    const base = {
      schemaVersion: 1,
      taskId: "T-0001",
      decidedAt: NOW,
      entryIds: ["E1"],
      decidedBy: "x",
    };
    expect(
      BrainDecisionSchema.safeParse({ ...base, decision: "auto_applied", role: "operator" })
        .success,
    ).toBe(false);
    expect(
      BrainDecisionSchema.safeParse({ ...base, decision: "approved", role: "factory" }).success,
    ).toBe(false);
    expect(
      BrainDecisionSchema.safeParse({ ...base, decision: "auto_applied", role: "factory" }).success,
    ).toBe(true);
    expect(
      BrainDecisionSchema.safeParse({
        ...base,
        decision: "approved",
        role: "operator",
        entryIds: [],
      }).success,
    ).toBe(false);
  });

  it("bounds ProposedEntrySchema", () => {
    expect(ProposedEntrySchema.parse(entry())).toEqual(entry());
    const bad: Partial<Record<keyof ProposedEntry, unknown>>[] = [
      { id: "1" },
      { title: "ab" },
      { title: "x".repeat(101) },
      { tags: ["Upper"] },
      { tags: ["a", "b", "c", "d", "e", "f"] },
      { context: "x".repeat(1201) },
      { statement: "" },
      { statement: "x".repeat(1201) },
      { consequences: "x".repeat(1201) },
      { appliesTo: [] },
      { appliesTo: ["normalizer"] },
      { evidence: [] },
      { evidence: Array.from({ length: 7 }, () => ({ kind: "failure", ref: "x" })) },
      { quotes: ["x".repeat(601)] },
      { supersedes: "src/a.md" },
      { level: "high" },
      { status: "waiting" },
    ];
    for (const over of bad) {
      expect(
        ProposedEntrySchema.safeParse({ ...entry(), ...over }).success,
        JSON.stringify(over).slice(0, 60),
      ).toBe(false);
    }
    expect(ProposedEntrySchema.safeParse({ ...entry(), extra: 1 }).success).toBe(false);
  });

  it("parses a proposal and a learning outcome", () => {
    const proposal = {
      schemaVersion: 1,
      taskId: "T-0001",
      tenantId: "local",
      projectId: "shop",
      createdAt: NOW,
      summary: "One lesson.",
      entries: [entry()],
    };
    expect(BrainProposalSchema.parse(proposal)).toEqual(proposal);
    expect(
      LearningSchema.safeParse({
        schemaVersion: 1,
        taskId: "T-0001",
        status: "nothing_to_learn",
        signals: [],
        note: "Merged; nothing to record",
        finishedAt: NOW,
      }).success,
    ).toBe(true);
  });

  it("resolves learning settings over the defaults", () => {
    expect(learningSettings()).toEqual(LEARNING_DEFAULTS);
    expect(learningSettings({ learning: { autoApply: false, guidanceLines: 2 } })).toMatchObject({
      autoApply: false,
      guidanceLines: 2,
      enabled: true,
    });
  });

  it("names the brain branch and workspace", () => {
    expect(brainBranchName("T-0001")).toBe("factory/brain/T-0001");
    expect(brainWorkspaceId("T-0001")).toBe("T-0001-brain");
    expect(() => brainBranchName("x")).toThrow();
    expect(brainSlug("¿Dónde se guardan las notas?")).toBe("donde-se-guardan-las-notas");
    expect(brainSlug("!!!")).toBe("entry");
  });
});

describe("materializeEntries (K7)", () => {
  it("numbers decisions after the highest, across gaps and four digits", () => {
    const existing = [
      file("brain/decisions/0001-a.md", "# 0001. A\n\n- Status: accepted\n"),
      file("brain/decisions/0007-b.md", "# 0007. B\n\n- Status: accepted\n"),
      file("brain/decisions/0099-c.md", "# 0099. C\n\n- Status: accepted\n"),
    ];
    const out = materializeEntries([decision()], existing, OPTS);
    expect(out.results.E1).toEqual({
      status: "write",
      path: "brain/decisions/0100-notes-are-stored-in-one-json-file.md",
    });
    const empty = materializeEntries(
      [
        decision(),
        decision({
          id: "E2",
          title: "Prices are shown in cents",
          statement: "Show prices in cents everywhere.",
        }),
      ],
      [],
      OPTS,
    );
    expect(Object.values(empty.results).map((r) => (r as { path: string }).path)).toEqual([
      "brain/decisions/0001-notes-are-stored-in-one-json-file.md",
      "brain/decisions/0002-prices-are-shown-in-cents.md",
    ]);
    expect(empty.files.every((f) => f.op === "add")).toBe(true);
  });

  it("names lessons by date, task, and slug, with a suffix on a clash", () => {
    const taken = file(
      "brain/lessons/2026-12-07-T-0007-run-the-tests-with-the-test-script.md",
      "x",
    );
    const out = materializeEntries([entry()], [taken], OPTS);
    expect(out.results.E1).toEqual({
      status: "write",
      path: "brain/lessons/2026-12-07-T-0007-run-the-tests-with-the-test-script-2.md",
    });
    const twice = materializeEntries(
      [entry(), entry({ id: "E2", statement: "Something else entirely about formatting code." })],
      [taken],
      OPTS,
    );
    expect((twice.results.E2 as { path: string }).path).toMatch(/-3\.md$/);
  });

  it("rewrites exactly one status line for supersedes and marks a gone or inactive target stale", () => {
    const old = renderDecision({
      number: "0003",
      title: "Notes live in memory",
      date: "2026-11-01",
      taskId: "T-0001",
      actor: "operator",
      layer: "project",
      tags: [],
      context: "",
      quotes: [],
      statement: "Keep notes in memory only.",
      consequences: "",
    });
    const existing = [file("brain/decisions/0003-notes-live-in-memory.md", old)];
    const out = materializeEntries(
      [decision({ supersedes: "brain/decisions/0003-notes-live-in-memory.md" })],
      existing,
      OPTS,
    );
    const rewritten = out.files.find(
      (f) => f.path === "brain/decisions/0003-notes-live-in-memory.md",
    );
    expect(rewritten?.op).toBe("status_line");
    const diff = old.split("\n").filter((l, i) => rewritten?.text.split("\n")[i] !== l);
    expect(diff).toEqual(["- Status: accepted"]);
    expect(rewritten?.text).toContain("- Status: superseded by 0004");

    const gone = materializeEntries(
      [decision({ supersedes: "brain/decisions/0009-missing.md" })],
      existing,
      OPTS,
    );
    expect(gone.results.E1?.status).toBe("stale");
    expect(gone.files).toEqual([]);
    const inactive = materializeEntries(
      [decision({ supersedes: "brain/decisions/0003-notes-live-in-memory.md" })],
      [
        file(
          "brain/decisions/0003-notes-live-in-memory.md",
          old.replace("accepted", "superseded by 0002"),
        ),
      ],
      OPTS,
    );
    expect(inactive.results.E1?.status).toBe("stale");

    const lessonOld = lessonText("Use the old runner", "2026-11-01");
    const superL = materializeEntries(
      [entry({ supersedes: "brain/lessons/2026-11-01-T-0001-use-the-old-runner.md" })],
      [file("brain/lessons/2026-11-01-T-0001-use-the-old-runner.md", lessonOld)],
      OPTS,
    );
    expect(superL.files[0]?.text).toContain(
      "- Status: superseded by 2026-12-07-T-0007-run-the-tests-with-the-test-script.md",
    );
  });

  it("appends glossary terms and conventions with and without the heading", () => {
    const term = entry({
      id: "E1",
      kind: "glossary_term",
      title: "Note",
      statement: "A short text the user keeps.",
    });
    const fresh = materializeEntries([term], [], OPTS);
    expect(fresh.files).toEqual([
      {
        layer: "project",
        path: "brain/glossary.md",
        op: "append",
        text: "## Terms\n\n- **Note**: A short text the user keeps.\n",
      },
    ]);
    const noHeading = materializeEntries(
      [term],
      [file("brain/glossary.md", "# Glossary\n\nIntro.\n")],
      OPTS,
    );
    expect(noHeading.files[0]?.text).toBe(
      "# Glossary\n\nIntro.\n\n## Terms\n\n- **Note**: A short text the user keeps.\n",
    );
    const withHeading = materializeEntries(
      [term],
      [
        file(
          "brain/glossary.md",
          "# Glossary\n\n## Terms\n\n- **Tag**: A label.\n\n## Other\n\nText.\n",
        ),
      ],
      OPTS,
    );
    expect(withHeading.files[0]?.text).toBe(
      "# Glossary\n\n## Terms\n\n- **Tag**: A label.\n- **Note**: A short text the user keeps.\n\n## Other\n\nText.\n",
    );
    const conv = entry({
      id: "E2",
      kind: "convention",
      title: "Named exports",
      statement: "Use named exports only.",
    });
    const c = materializeEntries(
      [conv],
      [file("brain/conventions.md", "# Conventions\n\n## Learned conventions\n")],
      OPTS,
    );
    expect(c.files[0]).toMatchObject({ path: "brain/conventions.md", op: "append" });
    expect(c.files[0]?.text).toBe(
      "# Conventions\n\n## Learned conventions\n\n- Use named exports only. (T-0007)\n",
    );
    const two = materializeEntries(
      [
        term,
        entry({ id: "E3", kind: "glossary_term", title: "Board", statement: "A list of notes." }),
      ],
      [],
      OPTS,
    );
    expect(two.files).toHaveLength(1);
    expect(two.files[0]?.text).toBe(
      "## Terms\n\n- **Note**: A short text the user keeps.\n- **Board**: A list of notes.\n",
    );
  });

  it("marks a term already defined as a duplicate, and a rerun as applied", () => {
    const term = entry({ kind: "glossary_term", title: "Note", statement: "Something new." });
    const out = materializeEntries(
      [term],
      [file("brain/glossary.md", "## Terms\n\n- **note**: Old.\n")],
      OPTS,
    );
    expect(out.results.E1?.status).toBe("duplicate");
    expect(out.files).toEqual([]);
    const same = entry({ kind: "glossary_term", title: "Note", statement: "Old." });
    expect(
      materializeEntries(
        [same],
        [file("brain/glossary.md", "## Terms\n\n- **Note**: Old.\n")],
        OPTS,
      ).results.E1?.status,
    ).toBe("applied");
    const first = materializeEntries([decision()], [], OPTS);
    const written = first.files.map((f) => file(f.path, f.text));
    const rerun = materializeEntries([decision()], written, OPTS);
    expect(rerun.results.E1).toMatchObject({ status: "applied", path: first.files[0]?.path });
    expect(rerun.files).toEqual([]);
  });

  it("marks a lesson with the same trigger or 0.8 word overlap as a duplicate", () => {
    const existing = [
      file(
        "brain/lessons/2026-11-01-T-0001-x.md",
        lessonText("Other title entirely", "2026-11-01", { trigger: "abcdef0123456789" }),
      ),
    ];
    const byTrigger = materializeEntries([entry({ trigger: "abcdef0123456789" })], existing, OPTS);
    expect(byTrigger.results.E1).toMatchObject({
      status: "duplicate",
      path: "brain/lessons/2026-11-01-T-0001-x.md",
    });
    const retired = [
      file(
        "brain/lessons/a.md",
        lessonText("Other", "2026-11-01", { status: "retired", trigger: "abcdef0123456789" }),
      ),
    ];
    expect(
      materializeEntries([entry({ trigger: "abcdef0123456789" })], retired, OPTS).results.E1
        ?.status,
    ).toBe("write");
    const words = materializeEntries(
      [entry({ title: "Run the tests", statement: "Guidance about Run the tests." })],
      [
        file(
          "brain/lessons/b.md",
          lessonText("Run the tests", "2026-11-01").replace(
            "Guidance about Run the tests.",
            "Guidance about run the tests now.",
          ),
        ),
      ],
      OPTS,
    );
    expect(words.results.E1?.status).toBe("duplicate");
  });

  it("retires the oldest unused active lessons at the cap, one per new lesson", () => {
    const existing = [
      file(
        "brain/lessons/2026-01-01-T-0001-a.md",
        lessonText("Alpha lesson", "2026-01-01", { trigger: "recent00000000aa" }),
      ),
      file("brain/lessons/2026-02-01-T-0001-b.md", lessonText("Beta lesson", "2026-02-01")),
      file("brain/lessons/2026-03-01-T-0001-c.md", lessonText("Gamma lesson", "2026-03-01")),
      file(
        "brain/lessons/2025-01-01-T-0001-z.md",
        lessonText("Old retired", "2025-01-01", { status: "retired" }),
      ),
    ];
    const out = materializeEntries([entry()], existing, {
      ...OPTS,
      maxActiveLessons: 3,
      recentTriggers: ["recent00000000aa"],
    });
    expect(out.retired).toEqual(["brain/lessons/2026-02-01-T-0001-b.md"]);
    const status = out.files.find((f) => f.path === "brain/lessons/2026-02-01-T-0001-b.md");
    expect(status).toMatchObject({ op: "status_line" });
    expect(status?.text).toContain("- Status: retired");
    expect(
      materializeEntries([entry()], existing, { ...OPTS, maxActiveLessons: 4 }).retired,
    ).toEqual([]);
  });

  it("is deterministic", () => {
    const existing = [file("brain/glossary.md", "## Terms\n")];
    const list = [
      decision(),
      entry({ id: "E2" }),
      entry({ id: "E3", kind: "glossary_term", title: "Note", statement: "A text." }),
    ];
    expect(materializeEntries(list, existing, OPTS)).toEqual(
      materializeEntries(list, existing, OPTS),
    );
  });
});

describe("renderDecision and renderLesson (K8)", () => {
  it("renders a decision that parseDecision reads, with verbatim quotes", () => {
    const quote = formatAnswerQuote({
      question: "¿Dónde se guardan las notas?",
      answer: "En un archivo JSON, por ahora",
      answeredBy: "operator",
    });
    const text = renderDecision({
      number: "0002",
      title: "Notes are stored in one JSON file",
      date: "2026-12-07",
      taskId: "T-0001",
      actor: "operator",
      layer: "project",
      tags: ["storage", "data"],
      context: "The app needs to keep notes.",
      quotes: [quote],
      statement: "Notes are stored in one JSON file.\nOne file per user.",
      consequences: "No database for notes.",
    });
    expect(parseDecision(text, "project", "brain/decisions/0002-x.md")).toEqual({
      layer: "project",
      path: "brain/decisions/0002-x.md",
      id: "0002",
      title: "Notes are stored in one JSON file",
      status: "accepted",
      tags: ["storage", "data"],
      decision: "Notes are stored in one JSON file. One file per user.",
    });
    expect(text).toContain(
      '- Question: "¿Dónde se guardan las notas?" Answer (operator): "En un archivo JSON, por ahora"',
    );
    expect(text).toContain("- Author: factory (task T-0001), approved by the Operator");
    expect(text).toContain("Settled in task T-0001:");
  });

  it("renders a lesson that parses into a BrainLesson", () => {
    const text = renderLesson({
      title: "Run the tests with the test script of the project",
      date: "2026-12-07",
      taskId: "T-0001",
      layer: "project",
      appliesTo: ["builder", "reviewers"],
      tags: ["tests", "commands"],
      trigger: "tool_denied builder Bash B13 4f9c21ab",
      context: "The builder ran npx vitest.",
      statement: 'Run the tests with "npm test". Do not call the runner through npx.',
      evidence: ["Command npx vitest is not allowed"],
    });
    expect(parseLesson(text, "project", "brain/lessons/x.md")).toEqual({
      layer: "project",
      path: "brain/lessons/x.md",
      title: "Run the tests with the test script of the project",
      status: "active",
      date: "2026-12-07",
      appliesTo: ["builder", "reviewers"],
      tags: ["tests", "commands"],
      trigger: "4f9c21ab",
      guidance: 'Run the tests with "npm test". Do not call the runner through npx.',
    });
    expect(text).toContain("- T-0001: Command npx vitest is not allowed");
  });

  it("parses a hand-written lesson with defaults", () => {
    expect(parseLesson("Just text", "factory", "brain/lessons/hand.md")).toMatchObject({
      title: "hand",
      status: "active",
      appliesTo: ["all"],
      tags: [],
      guidance: "",
    });
  });

  it("edits status lines and sections in place, keeping CRLF", () => {
    expect(setStatusLine("# T\r\n\r\n- Status: active\r\n", "retired")).toBe(
      "# T\r\n\r\n- Status: retired\r\n",
    );
    expect(setStatusLine("# T\n\nBody\n", "retired")).toBe("# T\n\n- Status: retired\n\nBody\n");
    expect(appendUnderHeading("## Terms\r\n\r\n- a\r\n", "## Terms", "- b")).toBe(
      "## Terms\r\n\r\n- a\r\n- b\r\n",
    );
  });
});

describe("client-safe texts (K11)", () => {
  const extraTerms = [
    ...Object.values(factoryConfig.machines).flatMap((m) => [m.model, m.provider]),
  ];
  it("keeps the brain gate texts and both commit messages client-safe", () => {
    const texts = [brainGateTexts({ conclusion: "success", blockers: [] })];
    for (const b of BRAIN_GATE_BLOCKERS) {
      texts.push(brainGateTexts({ conclusion: "action_required", blockers: [b] }));
    }
    texts.push(
      brainGateTexts({ conclusion: "action_required", blockers: [...BRAIN_GATE_BLOCKERS] }),
    );
    for (const t of texts) expect(() => assertClientSafe(t, { extraTerms })).not.toThrow();
    for (const m of [
      brainCommitMessage("T-0001"),
      brainMergeMessage("T-0042"),
      brainRevertCommitMessage("T-0001"),
      brainRevertMergeMessage("T-0042"),
    ]) {
      expect(() => assertClientSafe(m, { extraTerms })).not.toThrow();
    }
  });

  it("flags brain gate, brain writer, and a lesson path", () => {
    expect(findLeaks("checked by the brain gate").map((l) => l.rule)).toContain("machine_name");
    expect(findLeaks("the brain writer said").map((l) => l.rule)).toContain("machine_name");
    expect(
      findLeaks("see brain/lessons/2026-12-07-T-0001-run-tests.md").map((l) => l.rule),
    ).toContain("brain_path");
    expect(findLeaks("see lessons/2026-12-07-T-0001-run-tests.md").length).toBeGreaterThan(0);
  });
});

describe("revert and promote helpers (milestone 5 WP7)", () => {
  it("removeLine removes the first equal line and keeps the line ending", () => {
    expect(removeLine("## Terms\n\n- a\n- b\n", "- a")).toBe("## Terms\n\n- b\n");
    expect(removeLine("## Terms\r\n\r\n- a\r\n- b\r\n", "- b")).toBe("## Terms\r\n\r\n- a\r\n");
    expect(removeLine("- a\n", "- c")).toBeUndefined();
  });

  it("withdrawnStatus and the revert messages are fixed texts", () => {
    expect(withdrawnStatus("T-0007")).toBe("withdrawn (T-0007 reverted)");
    expect(brainRevertCommitMessage("T-0007")).toBe("Withdraw project notes from T-0007");
    expect(brainRevertMergeMessage("T-0007")).toBe("Merge withdrawn project notes from T-0007");
    expect(() => brainRevertCommitMessage("nope")).toThrow();
  });

  it("brainPromoteCommands prints a branch and a copy, and refuses anything but a lesson", () => {
    const path = "brain/lessons/2026-12-07-T-0001-do-not-push.md";
    expect(
      brainPromoteCommands({
        path,
        learnedFile: "/home/o/.apptoria/learned/brain/lessons/2026-12-07-T-0001-do-not-push.md",
        factoryRoot: "/home/o/apptoria",
        windows: false,
      }),
    ).toEqual([
      'git -C "/home/o/apptoria" switch -c brain/promote-2026-12-07-T-0001-do-not-push',
      'cp "/home/o/.apptoria/learned/brain/lessons/2026-12-07-T-0001-do-not-push.md" "/home/o/apptoria/brain/lessons/2026-12-07-T-0001-do-not-push.md"',
    ]);
    const win = brainPromoteCommands({
      path,
      learnedFile: "F:\\f\\.apptoria\\learned\\brain\\lessons\\x.md",
      factoryRoot: "F:\\f\\",
      windows: true,
    });
    expect(win[1]).toBe(
      'Copy-Item "F:\\f\\.apptoria\\learned\\brain\\lessons\\x.md" "F:\\f\\brain\\lessons\\2026-12-07-T-0001-do-not-push.md"',
    );
    expect(() =>
      brainPromoteCommands({
        path: "brain/decisions/0001-x.md",
        learnedFile: "x",
        factoryRoot: "y",
        windows: false,
      }),
    ).toThrow(/Only a lesson/);
  });
});
