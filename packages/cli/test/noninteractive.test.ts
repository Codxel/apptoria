import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { answersTemplate, HOW_TO_ANSWER, parseAnswersFile } from "../src/answer-command.js";
import { type DoctorProbes, doctorCommand, gitAtLeast, isNetworkPath } from "../src/doctor.js";
import { aliasNotice, commandPrefix } from "../src/hints.js";
import type { Io } from "../src/io.js";
import { decodeText, readTextFile } from "../src/read-text-file.js";
import { run } from "../src/run.js";
import { mergeDenied, renderReviewLine, renderTaskDetail } from "../src/status.js";

const EXAMPLE_SCRIPT = fileURLToPath(
  new URL("../../../examples/fake-run/script.json", import.meta.url),
);

const MACHINE_NAMES = [
  "normalizer",
  "supervisor",
  "builder",
  "previewNote",
  "securityReviewer",
  "uxReviewer",
  "uiReviewer",
  "codeReviewer",
  "approver",
  "riskClassifier",
  "brainWriter",
];

const TEST_CONFIG = {
  machines: Object.fromEntries(
    MACHINE_NAMES.map((m) => [
      m,
      { provider: "anthropic", model: "claude-opus-5-5", maxBudgetUsd: 1 },
    ]),
  ),
  limits: {
    taskBudgetUsd: 10,
    maxConcurrentTasks: 3,
    maxCiAttempts: 3,
    maxApprovalRounds: 3,
    maxTaskDurationMinutes: 300,
    answerReminderDays: 7,
    answerBlockDays: 14,
  },
};

/** UTF-16 LE with BOM, as Windows PowerShell 5 writes with `Out-File` or `>`. */
function utf16(text: string): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("commandPrefix", () => {
  it("matches how the CLI was started", () => {
    expect(commandPrefix({ npm_lifecycle_event: "apptoria", COREPACK_ROOT: "C:\\node" })).toBe(
      "corepack pnpm apptoria",
    );
    expect(commandPrefix({ npm_lifecycle_event: "apptoria" })).toBe("pnpm apptoria");
    expect(commandPrefix({ COREPACK_ROOT: "/usr/lib/node" })).toBe("apptoria");
    expect(commandPrefix({})).toBe("apptoria");
  });

  it("writes the new name when started through the old factory alias", () => {
    expect(commandPrefix({ npm_lifecycle_event: "factory", COREPACK_ROOT: "C:\\node" })).toBe(
      "corepack pnpm apptoria",
    );
  });
});

describe("aliasNotice", () => {
  it("speaks only when the CLI was started as factory", () => {
    expect(aliasNotice("factory", "main.js")).toMatch(/now called apptoria/);
    expect(aliasNotice(undefined, "factory")).toMatch(/now called apptoria/);
    expect(aliasNotice(undefined, "factory.cmd")).toMatch(/now called apptoria/);
    expect(aliasNotice("apptoria", "main.js")).toBeUndefined();
    expect(aliasNotice(undefined, "apptoria")).toBeUndefined();
    expect(aliasNotice(undefined, undefined)).toBeUndefined();
  });
});

describe("readTextFile", () => {
  it("reads UTF-8 with and without BOM and UTF-16 LE with BOM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "apptoria-text-"));
    const text = 'café {"a": 1}\r\n';
    writeFileSync(join(dir, "plain.txt"), text, "utf8");
    writeFileSync(
      join(dir, "bom.txt"),
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(text)]),
    );
    writeFileSync(join(dir, "utf16.txt"), utf16(text));
    for (const name of ["plain.txt", "bom.txt", "utf16.txt"]) {
      expect(await readTextFile(join(dir, name))).toBe(text);
    }
    await expect(readTextFile(join(dir, "missing.txt"))).rejects.toThrow("File not found");
    expect(() => decodeText(Buffer.from([0xfe, 0xff, 0, 0x61]))).toThrow("big endian");
  });
});

describe("parseAnswersFile", () => {
  it("ignores unknown keys and treats an empty entry as unanswered", () => {
    const parsed = parseAnswersFile(
      JSON.stringify({
        round: 2,
        note: "ignored",
        answers: [
          { id: "Q1", question: "ignored", selection: ["a"], free_text: " also " },
          { id: "Q2", selection: [], free_text: "  " },
          { id: "Q3", free_text: "only text" },
        ],
        unanswered: ["Q4"],
      }),
    );
    expect(parsed).toEqual({
      round: 2,
      answers: [
        { id: "Q1", selection: ["a"], free_text: "also", answered_by: "operator" },
        // Milestone 8 item 29: free text alone is a free text answer, read by the interpretation.
        {
          id: "Q3",
          selection: [],
          free_text: "only text",
          answer: "only text",
          answered_by: "operator",
        },
      ],
      unanswered: ["Q4", "Q2"],
    });
  });

  const questions = [
    {
      id: "Q1",
      type: "single" as const,
      options: [
        { id: "a", text: "Hello" },
        { id: "b", text: "Welcome" },
      ],
      suggestion: ["a"],
    },
    {
      id: "Q2",
      type: "multiple" as const,
      options: [
        { id: "a", text: "Email" },
        { id: "b", text: "SMS" },
        { id: "c", text: "Push" },
      ],
      suggestion: ["a", "b"],
    },
  ];
  const one = (answers: unknown[], extra: Record<string, unknown> = {}) =>
    parseAnswersFile(JSON.stringify({ answers, ...extra }), questions);

  it("reads one answer field: letters, empty for the recommended option, or free text", () => {
    for (const raw of ["b", "B", "b.", "B)", "(b)", " b "]) {
      expect(one([{ id: "Q1", answer: raw }]).answers[0]).toMatchObject({ selection: ["b"] });
    }
    expect(one([{ id: "Q1", answer: "" }]).answers[0]).toEqual({
      id: "Q1",
      selection: ["a"],
      answer: "",
      answered_by: "operator",
    });
    expect(one([{ id: "Q2", answer: "a, c" }]).answers[0]).toMatchObject({
      selection: ["a", "c"],
    });
    expect(one([{ id: "Q2", answer: "" }]).answers[0]).toMatchObject({ selection: ["a", "b"] });
    // A letter that names no option, two letters for a single choice, or words: free text.
    for (const raw of ["z", "a, b", "Welcome, but in bold"]) {
      expect(one([{ id: "Q1", answer: raw }]).answers[0]).toEqual({
        id: "Q1",
        selection: [],
        free_text: raw,
        answer: raw,
        answered_by: "operator",
      });
    }
    expect(one([{ id: "Q1", answer: "" }], { unanswered: ["Q1"] })).toMatchObject({
      answers: [],
      unanswered: ["Q1"],
    });
    expect(() => one([{ id: "Q9", answer: "a" }])).toThrow("unknown question");
    expect(() => one([{ id: "Q1", answer: 3 }])).toThrow('"answer" must be text');
  });

  it("rejects malformed files", () => {
    expect(() => parseAnswersFile("{")).toThrow("not valid JSON");
    expect(() => parseAnswersFile("{}")).toThrow('needs an "answers" list');
    expect(() => parseAnswersFile('{"answers":[{"selection":["a"]}]}')).toThrow('needs an "id"');
    expect(() => parseAnswersFile('{"answers":[{"id":"Q1","selection":"a"}]}')).toThrow(
      "list of option ids",
    );
    expect(() => parseAnswersFile('{"round":"1","answers":[]}')).toThrow("whole number");
  });
});

describe("answersTemplate", () => {
  it("writes one answer field per question and one line on how to answer", () => {
    const template = answersTemplate({
      schemaVersion: 1,
      audience: "internal",
      taskId: "T-0001",
      round: 1,
      language: "en",
      proposeClosing: false,
      questions: [
        {
          id: "Q1",
          topic: "t",
          question: "Which greeting?",
          why_it_matters: "w",
          type: "single",
          options: [
            { id: "a", text: "Hello" },
            { id: "b", text: "Welcome" },
          ],
          suggestion: ["a"],
          free_text: { label: "Other" },
          if_unanswered: "Hello.",
          internal_reason: "r",
          point_ids: ["P1"],
          impact: "low",
        },
      ],
    });
    expect(template.how_to_answer).toBe(HOW_TO_ANSWER);
    expect(template.answers[0]).toMatchObject({
      options: ["a. Hello", "b. Welcome"],
      recommended: "a",
      answer: "",
    });
    expect(template.answers[0]).not.toHaveProperty("selection");
    // Sent back unchanged, it takes the recommended options.
    const parsed = parseAnswersFile(JSON.stringify(template), [
      { id: "Q1", type: "single", options: [{ id: "a", text: "Hello" }], suggestion: ["a"] },
    ]);
    expect(parsed.answers).toEqual([
      { id: "Q1", selection: ["a"], answer: "", answered_by: "operator" },
    ]);
  });
});

describe("renderTaskDetail and mergeDenied", () => {
  it("merges metas and events without counting a call twice", () => {
    const denied = mergeDenied(
      [
        {
          step: "analyze",
          denied: [
            { tool: "StructuredOutput", ruleId: "engine_permission" },
            { tool: "StructuredOutput", ruleId: "engine_permission" },
          ],
        },
        { step: "build" },
      ],
      [
        {
          type: "hook_denied",
          step: "analyze",
          data: { tool: "StructuredOutput", ruleId: "engine_permission" },
        },
        { type: "hook_denied", step: "build", data: { ruleId: "tripwire_default_branch" } },
        { type: "transition" },
      ],
    );
    expect(denied).toEqual([
      { step: "analyze", tool: "StructuredOutput", ruleId: "engine_permission", count: 2 },
      { step: "build", tool: "(none)", ruleId: "tripwire_default_branch", count: 1 },
    ]);
  });
});

describe("review lines in the detail view", () => {
  const review = {
    schemaVersion: 1 as const,
    taskId: "T-0001",
    round: 2,
    headSha: "abc",
    evidence: "diff" as const,
    decidedBy: "model" as const,
    summary: "s",
  };
  const finding = (id: string, severity: "critical" | "high" | "low") => ({
    id,
    severity,
    title: "t",
    detail: "d",
    scopeChange: false,
  });

  it("counts findings by severity and names carried and skipped reviews", () => {
    expect(
      renderReviewLine({
        ...review,
        reviewer: "security",
        status: "completed",
        findings: [finding("SEC-1", "critical"), finding("SEC-2", "low"), finding("SEC-3", "low")],
      }),
    ).toBe("security: completed, 1 critical, 2 low");
    expect(
      renderReviewLine({
        ...review,
        reviewer: "ui",
        status: "carried_forward",
        carriedFromRound: 1,
        findings: [],
      }),
    ).toBe("ui: carried forward from round 1, no findings");
    expect(
      renderReviewLine({
        ...review,
        reviewer: "ux",
        status: "skipped",
        statusReason: "no UI in this change",
        decidedBy: "rule",
        findings: [],
      }),
    ).toBe("ux: skipped (no UI in this change), no findings");
  });
});

describe("doctor", () => {
  function setup(extra: Record<string, string> = {}, config: object = TEST_CONFIG) {
    const base = mkdtempSync(join(tmpdir(), "apptoria-doctor-"));
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(config)};\n`);
    const out: string[] = [];
    const io: Io = {
      out: (l) => out.push(l),
      err: (l) => out.push(l),
      env: { APPTORIA_HOME: join(base, "home"), APPTORIA_CONFIG: configPath, ...extra },
      homeDir: base,
      factoryRoot: base,
    };
    return { io, out, text: () => out.join("\n") };
  }
  const allGood: DoctorProbes = {
    engineBinary: () => "/bin/claude",
    git: () => "git version 2.50.0",
    playwrightCore: () => false,
    browser: () => undefined,
    runner: async () => undefined,
    projects: async () => [],
  };

  it("exits 0 when a real run can start, never printing the key", async () => {
    const c = setup({ ANTHROPIC_API_KEY: "sk-ant-secret" });
    expect(await doctorCommand([], c.io, allGood)).toBe(0);
    expect(c.text()).toContain("API key: ANTHROPIC_API_KEY found (environment)");
    expect(c.text()).toContain("Engine binary (anthropic): found");
    expect(c.text()).toContain("git: git version 2.50.0");
    expect(c.text()).toContain("playwright-core: not installed");
    expect(c.text()).toContain("Browser: none");
    expect(c.text()).toContain("Ready: a real run can start.");
    expect(c.text()).not.toContain("sk-ant-secret");
  });

  it("reports automatic merge, the git version for the hooks, and each product's merge hooks", async () => {
    const c = setup({ ANTHROPIC_API_KEY: "sk-ant-x" });
    const repo = join(c.io.homeDir, "demo");
    mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-b", "main"], { cwd: repo, stdio: "ignore" });
    const probes: DoctorProbes = {
      ...allGood,
      projects: async () => [
        { tenantId: "local", projectId: "demo", location: repo, createdAt: "2026-12-07T00:00:00Z" },
      ],
    };
    expect(await doctorCommand([], c.io, probes)).toBe(0);
    expect(c.text()).toContain("Automatic merge: on (");
    expect(c.text()).toContain("Merge hooks (demo): not installed");
    expect(c.text()).toContain("Merge hooks: details and fixes with: apptoria hooks status");
    expect(c.text()).not.toContain("needed for the merge hooks");

    const off = setup({ ANTHROPIC_API_KEY: "sk-ant-x", APPTORIA_AUTO_MERGE: "off" });
    const oldGit = { ...allGood, git: () => "git version 2.28.1" };
    expect(await doctorCommand([], off.io, oldGit)).toBe(0);
    expect(off.text()).toContain("Automatic merge: off in this session (APPTORIA_AUTO_MERGE)");
    expect(off.text()).toContain("git: 2.29 or later is needed for the merge hooks; update Git");
  });

  // Milestone 8 item 25: the neutral author of each product and where it comes from.
  it("shows each product's commit author and its source", async () => {
    const c = setup({ ANTHROPIC_API_KEY: "sk-ant-x" });
    const repo = join(c.io.homeDir, "shop");
    mkdirSync(repo, { recursive: true });
    const g = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
    g("init", "-b", "main");
    g("config", "user.name", "Shop Owner");
    g("config", "user.email", "owner@example.com");
    g("config", "commit.gpgsign", "false");
    writeFileSync(join(repo, "README.md"), "# Shop\n");
    g("add", "-A");
    g("commit", "-q", "-m", "chore: init");
    const probes: DoctorProbes = {
      ...allGood,
      projects: async () => [
        { tenantId: "local", projectId: "shop", location: repo, createdAt: "2026-12-07T00:00:00Z" },
      ],
    };
    expect(await doctorCommand([], c.io, probes)).toBe(0);
    expect(c.text()).toContain(
      "Commit author (shop): Shop Owner <owner@example.com> (the product repo's git identity)",
    );

    const configured = setup(
      { ANTHROPIC_API_KEY: "sk-ant-x" },
      {
        ...TEST_CONFIG,
        product: { commitAuthor: { name: "Dev Team", email: "team@example.com" } },
      },
    );
    expect(await doctorCommand([], configured.io, probes)).toBe(0);
    expect(configured.text()).toContain(
      "Commit author (shop): Dev Team <team@example.com> (product.commitAuthor in the factory config)",
    );

    mkdirSync(join(repo, "brain"), { recursive: true });
    writeFileSync(
      join(repo, "brain", "factory.json"),
      JSON.stringify({ commitAuthor: { name: "Shop Team", email: "shop@example.com" } }),
    );
    g("add", "-A");
    g("commit", "-q", "-m", "chore: author");
    const product = setup({ ANTHROPIC_API_KEY: "sk-ant-x" });
    expect(await doctorCommand([], product.io, probes)).toBe(0);
    expect(product.text()).toContain(
      "Commit author (shop): Shop Team <shop@example.com> (brain/factory.json commitAuthor)",
    );
  });

  it("exits 1 for a missing key, a missing binary, or no git", async () => {
    const noKey = setup();
    expect(await doctorCommand([], noKey.io, allGood)).toBe(1);
    expect(noKey.text()).toContain("ANTHROPIC_API_KEY missing");
    expect(noKey.text()).toContain("Not ready: 1 problem(s) above.");

    const odd = setup({ ANTHROPIC_API_KEY: "sk-proj-x" });
    expect(await doctorCommand([], odd.io, allGood)).toBe(1);

    const broken = setup({ ANTHROPIC_API_KEY: "sk-ant-x" });
    const probes = { ...allGood, engineBinary: () => undefined, git: () => undefined };
    expect(await doctorCommand([], broken.io, probes)).toBe(1);
    expect(broken.text()).toContain("Engine binary (anthropic): missing");
    expect(broken.text()).toContain("git: not found on the path");
    expect(broken.text()).toContain("Not ready: 2 problem(s) above.");
  });

  it("reports engine problems and needs no key or binary for the fake runner", async () => {
    const fake = setup({ APPTORIA_AGENT_RUNNER: "fake", APPTORIA_FAKE_SCRIPT: EXAMPLE_SCRIPT });
    const probes = { ...allGood, engineBinary: () => undefined };
    expect(await doctorCommand([], fake.io, probes)).toBe(0);
    expect(fake.text()).toContain("API key: not needed (fake runner)");
    expect(fake.text()).not.toContain("Engine binary");

    const noScript = setup({ APPTORIA_AGENT_RUNNER: "fake" });
    expect(await doctorCommand([], noScript.io, allGood)).toBe(1);
    expect(noScript.text()).toContain("APPTORIA_FAKE_SCRIPT is not set");

    const bad = setup({ ANTHROPIC_API_KEY: "sk-ant-x", APPTORIA_CONFIG: "/nope/config.mjs" });
    expect(await doctorCommand([], bad.io, allGood)).toBe(1);
    expect(bad.text()).toContain("Config: not checked");
  });

  it("reports the browser the capturer would use, never failing the check for it", async () => {
    const seen: { browsersDir: string; channel?: string }[] = [];
    const withChrome: DoctorProbes = {
      ...allGood,
      playwrightCore: () => true,
      browser: (input) => {
        seen.push(input);
        return {
          label: "Microsoft Edge (channel msedge)",
          path: "C:\\Edge\\msedge.exe",
          launch: { channel: "msedge" },
        };
      },
    };
    const c = setup({ ANTHROPIC_API_KEY: "sk-ant-x", APPTORIA_BROWSER_CHANNEL: "msedge" });
    expect(await doctorCommand([], c.io, withChrome)).toBe(0);
    expect(c.text()).toContain("playwright-core: present");
    expect(c.text()).toContain("Browser: Microsoft Edge (channel msedge) at C:\\Edge\\msedge.exe");
    expect(seen).toEqual([
      { browsersDir: join(c.io.env.APPTORIA_HOME ?? "", "browsers"), channel: "msedge" },
    ]);

    const none = setup({ ANTHROPIC_API_KEY: "sk-ant-x" });
    const noBrowser = { ...allGood, playwrightCore: () => true };
    expect(await doctorCommand([], none.io, noBrowser)).toBe(0);
    expect(none.text()).toContain("Browser: none, UI reviews are code-only");
    expect(none.text()).toContain("PLAYWRIGHT_BROWSERS_PATH");
    expect(none.text()).toContain(join(none.io.env.APPTORIA_HOME ?? "", "browsers"));
  });

  it("reports an old git, the runner, the backup target, and a network home without failing", async () => {
    const c = setup({ ANTHROPIC_API_KEY: "sk-ant-x" });
    const runner = {
      runnerId: "r1",
      tenantId: "local",
      host: "pc",
      pid: 4312,
      build: "0.0.1+old",
      slots: 3,
      startedAt: "2026-12-07T09:00:00.000Z",
      heartbeatAt: "2026-12-07T09:00:00.000Z",
    };
    const probes = { ...allGood, git: () => "git version 2.30.1", runner: async () => runner };
    expect(await doctorCommand([], c.io, probes)).toBe(0);
    expect(c.text()).toContain("git: 2.31 or later is needed to publish with a token");
    expect(c.text()).toContain("Runner: running (pid 4312, build 0.0.1+old)");
    expect(c.text()).toContain("Restart it: apptoria runner restart");
    expect(c.text()).toContain("Backup target: not set (APPTORIA_BACKUP_DIR)");

    const target = mkdtempSync(join(tmpdir(), "apptoria-target-"));
    const ok = setup({ ANTHROPIC_API_KEY: "sk-ant-x", APPTORIA_BACKUP_DIR: target });
    expect(await doctorCommand([], ok.io, allGood)).toBe(0);
    expect(ok.text()).toContain(`Backup target: ${target} (exists, writable)`);
    expect(ok.text()).toContain("Runner: not running. Start it with: apptoria runner start");
    expect(ok.text()).not.toContain("2.31 or later");
    const gone = setup({ ANTHROPIC_API_KEY: "sk-ant-x", APPTORIA_BACKUP_DIR: join(target, "x") });
    expect(await doctorCommand([], gone.io, allGood)).toBe(0);
    expect(gone.text()).toContain("is missing or not writable");

    expect(isNetworkPath("\\\\nas\\share\\apptoria")).toBe(true);
    expect(isNetworkPath("//nas/share")).toBe(true);
    expect(isNetworkPath("C:\\factory")).toBe(false);
    expect(isNetworkPath("/home/op/factory")).toBe(false);
    expect(gitAtLeast("git version 2.31.0.windows.1", [2, 31])).toBe(true);
    expect(gitAtLeast("git version 1.9.5", [2, 31])).toBe(false);
  });

  it("runs through the CLI with the real probes", async () => {
    const c = setup({ APPTORIA_AGENT_RUNNER: "fake", APPTORIA_FAKE_SCRIPT: EXAMPLE_SCRIPT });
    expect(await run(["doctor"], c.io)).toBe(0);
    expect(c.text()).toMatch(/git: git version/);
  });
});

describe("answer, plan, resume --instructions-file, status T-NNNN (fake runner)", {
  timeout: 120_000,
}, () => {
  let base: string;
  let repo: string;
  let env: Record<string, string>;
  let full: Record<string, Record<string, unknown>[]>;

  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "apptoria-cli-noninteractive-"));
    repo = join(base, "demo-app");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(
      join(repo, "package.json"),
      JSON.stringify({ name: "demo-app", private: true, scripts: { test: "node --test" } }),
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "chore: init");
    const configPath = join(base, "factory.config.mjs");
    writeFileSync(configPath, `export default ${JSON.stringify(TEST_CONFIG)};\n`);
    full = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8"));
    env = {
      APPTORIA_HOME: join(base, "home"),
      APPTORIA_CONFIG: configPath,
      APPTORIA_AGENT_RUNNER: "fake",
      // Several tasks of one product with the same script: the milestone 1 to 6 scenarios, no turns.
      APPTORIA_TURNS: "off",
      APPTORIA_FAKE_SCRIPT: EXAMPLE_SCRIPT,
      npm_lifecycle_event: "apptoria",
      COREPACK_ROOT: "/corepack",
    };
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  function io(extraEnv: Record<string, string> = {}) {
    const out: string[] = [];
    const err: string[] = [];
    const value: Io = {
      out: (l) => out.push(l),
      err: (l) => err.push(l),
      env: { ...env, ...extraEnv },
      homeDir: base,
      factoryRoot: base,
      isTTY: false,
    };
    return { out, err, io: value, text: () => out.join("\n") };
  }

  function stateOf(id: string, extraEnv: Record<string, string> = {}) {
    const c = io(extraEnv);
    return run(["status", id], c.io).then(() => /State: (\w+)/.exec(c.text())?.[1]);
  }

  it("drives a parked task with answer --template and answer --answers (UTF-16 LE file)", async () => {
    const parked = io();
    expect(await run(["task", "add a health endpoint", "--repo", repo], parked.io)).toBe(0);
    expect(parked.text()).toContain("T-0001 is awaiting_answers");
    expect(parked.text()).toContain(
      "Or: corepack pnpm apptoria answer T-0001 --template answers.json",
    );

    const templatePath = join(base, "answers.json");
    const t = io();
    expect(await run(["answer", "T-0001", "--template", templatePath], t.io)).toBe(0);
    expect(t.text()).toContain("corepack pnpm apptoria answer T-0001 --answers");
    const template = JSON.parse(readFileSync(templatePath, "utf8"));
    expect(template.round).toBe(1);
    expect(template.answers[0]).toMatchObject({
      id: "Q1",
      question: "What should the health check return?",
      recommended: expect.any(String),
      answer: "",
    });
    expect(template.answers[0].options[0]).toMatch(/^a\. /);

    // A wrong round and an unknown question id fail with exit 1 and move nothing.
    const wrongRound = join(base, "wrong-round.json");
    writeFileSync(wrongRound, JSON.stringify({ ...template, round: 2 }));
    const w = io();
    expect(await run(["answer", "T-0001", "--answers", wrongRound], w.io)).toBe(1);
    expect(w.err.join("\n")).toContain("is for round 2, but T-0001 is at round 1");
    const unknown = join(base, "unknown.json");
    writeFileSync(
      unknown,
      JSON.stringify({ answers: [...template.answers, { id: "Q9", selection: ["a"] }] }),
    );
    const u = io();
    expect(await run(["answer", "T-0001", "--answers", unknown], u.io)).toBe(1);
    expect(u.err.join("\n")).toContain("Q9: unknown question");
    expect(await stateOf("T-0001")).toBe("awaiting_answers");

    // The template sent back as is, saved by PowerShell 5 as UTF-16 LE with BOM.
    const answersPath = join(base, "answers-utf16.json");
    writeFileSync(answersPath, utf16(readFileSync(templatePath, "utf8")));
    const a = io();
    expect(await run(["answer", "T-0001", "--answers", answersPath], a.io)).toBe(0);
    expect(a.err).toEqual([]);
    expect(a.text()).toContain("Recorded 1 answer(s) and 0 unanswered for T-0001, round 1.");
    expect(a.text()).toMatch(/T-0001 is human_review: Risk medium: /);

    const again = io();
    expect(await run(["answer", "T-0001", "--template", templatePath], again.io)).toBe(1);
    expect(again.err.join("\n")).toContain("T-0001 is not awaiting answers (state human_review)");
  });

  it("answer --no-run records the answers and stops", async () => {
    const parked = io();
    expect(await run(["task", "add a health endpoint", "--repo", repo], parked.io)).toBe(0);
    const id = /Created (T-\d{4})/.exec(parked.text())?.[1] as string;
    const path = join(base, "skip.json");
    writeFileSync(path, JSON.stringify({ answers: [{ id: "Q1", selection: [] }] }));
    const c = io();
    expect(await run(["answer", id, "--answers", path, "--no-run"], c.io)).toBe(0);
    expect(c.text()).toContain(`Recorded 0 answer(s) and 1 unanswered for ${id}, round 1.`);
    expect(c.text()).toContain(
      `${id} is analyzing. Continue with: corepack pnpm apptoria resume ${id}`,
    );
    expect(await stateOf(id)).toBe("analyzing");
  });

  it("rejects bad answer and plan usage", async () => {
    const both = io();
    expect(await run(["answer", "T-0001", "--template", "a", "--answers", "b"], both.io)).toBe(1);
    expect(both.err.join("\n")).toContain("Give one of --template or --answers");
    const none = io();
    expect(await run(["plan", "T-0001"], none.io)).toBe(1);
    expect(none.err.join("\n")).toContain("Give exactly one action");
    const missing = io();
    expect(await run(["answer", "T-0001", "--answers", join(base, "nope.json")], missing.io)).toBe(
      1,
    );
    expect(missing.err.join("\n")).toContain("File not found");
  });

  it("plan --show, --refine-file, and --approve from plan_review", async () => {
    // A plan that touches auth needs approval, so the task parks at plan_review.
    // Milestone 8 item 8: the area holds only when an affected file or a touching point backs it.
    const first = full["supervisor:plan"]?.[0];
    const plan = {
      ...first,
      sensitiveAreas: ["auth"],
      affectedFiles: [
        ...((first?.affectedFiles as string[] | undefined) ?? []),
        "src/auth/session.mjs",
      ],
    };
    const [question, close] = full["supervisor:analyze"] ?? [];
    const script = join(base, "plan-script.json");
    writeFileSync(
      script,
      JSON.stringify({
        ...full,
        "supervisor:analyze": [question, close, close, close],
        "supervisor:plan": [plan, plan],
      }),
    );
    const scriptEnv = { APPTORIA_FAKE_SCRIPT: script };
    const created = io(scriptEnv);
    expect(await run(["task", "add a health endpoint", "--repo", repo], created.io)).toBe(0);
    const id = /Created (T-\d{4})/.exec(created.text())?.[1] as string;
    const answers = join(base, "plan-answers.json");
    const t = io(scriptEnv);
    expect(await run(["answer", id, "--template", answers], t.io)).toBe(0);
    const a = io(scriptEnv);
    expect(await run(["answer", id, "--answers", answers], a.io)).toBe(0);
    expect(a.text()).toContain(`${id} is plan_review: auth`);
    expect(a.text()).toContain(`Or: corepack pnpm apptoria plan ${id} --show`);

    const show = io(scriptEnv);
    expect(await run(["plan", id, "--show"], show.io)).toBe(0);
    expect(show.text()).toContain("Report the service health so monitoring can check it.");
    expect(show.text()).toContain("Approval reasons: auth");
    expect(show.text()).toContain(`Approve: corepack pnpm apptoria plan ${id} --approve`);

    const empty = join(base, "empty.txt");
    writeFileSync(empty, "\r\n");
    const e = io(scriptEnv);
    expect(await run(["plan", id, "--refine-file", empty], e.io)).toBe(1);
    expect(await stateOf(id, scriptEnv)).toBe("plan_review");

    const comments = join(base, "comments.txt");
    writeFileSync(comments, utf16("Keep the function name health.\r\n"));
    const r = io(scriptEnv);
    expect(await run(["plan", id, "--refine-file", comments], r.io)).toBe(0);
    expect(r.err).toEqual([]);
    expect(r.text()).toContain(`Sent ${id} back to analysis with your comments.`);
    expect(r.text()).toContain(`${id} is plan_review`);

    const approve = io(scriptEnv);
    expect(await run(["plan", id, "--approve"], approve.io)).toBe(0);
    expect(approve.text()).toContain(`Plan approved for ${id}.`);
    expect(approve.text()).toMatch(
      new RegExp(`${id} is human_review: Risk high: The spec declares a sensitive area`),
    );

    const late = io(scriptEnv);
    expect(await run(["plan", id, "--approve"], late.io)).toBe(1);
    expect(late.err.join("\n")).toContain("is not in plan review (state human_review)");
  });

  it("resume --instructions-file passes the file text, and status T-NNNN shows the details", async () => {
    const broken = join(base, "broken-script.json");
    writeFileSync(
      broken,
      JSON.stringify({ normalizer: full.normalizer, "supervisor:analyze": [] }),
    );
    const first = io({ APPTORIA_FAKE_SCRIPT: broken });
    expect(await run(["task", "retry me", "--repo", repo, "--no-input"], first.io)).toBe(2);
    const id = /Created (T-\d{4})/.exec(first.text())?.[1] as string;
    expect(first.text()).toContain(
      `Run: corepack pnpm apptoria resume ${id} to retry, optionally with --instructions "<what to change>" or --instructions-file <path>`,
    );

    const status = io({ APPTORIA_FAKE_SCRIPT: broken });
    expect(await run(["status", id], status.io)).toBe(0);
    const detail = status.text();
    expect(detail).toContain(`${id}  demo-app  Add a health endpoint`);
    expect(detail).toContain("State: blocked: ");
    expect(detail).toMatch(/Spent: \$0\.\d\d of \$8\.00 \(normalizer \$0\.01/);
    expect(detail).toContain("Denied tool calls: none");
    expect(detail).toContain(`Run: corepack pnpm apptoria resume ${id} to retry`);

    const both = io({ APPTORIA_FAKE_SCRIPT: broken });
    const file = join(base, "instructions.txt");
    expect(
      await run(["resume", id, "--instructions", "x", "--instructions-file", file], both.io),
    ).toBe(1);
    expect(both.err.join("\n")).toContain("not both");

    writeFileSync(file, utf16("Use the existing helpers.\r\n"));
    const resumed = io({ APPTORIA_FAKE_SCRIPT: broken });
    expect(await run(["resume", id, "--instructions-file", file, "--no-input"], resumed.io)).toBe(
      2,
    );
    expect(resumed.text()).not.toContain(`Retrying ${id}.`);
    const runJson = JSON.parse(
      readFileSync(join(env.APPTORIA_HOME as string, "runs", id, "run.json"), "utf8"),
    );
    const input = readFileSync(
      join(env.APPTORIA_HOME as string, "runs", id, "events.jsonl"),
      "utf8",
    );
    expect(input).toContain("unblocked by the Operator");
    expect(runJson.pendingFeedback ?? "").toBe("Use the existing helpers.");

    const missing = io();
    expect(await run(["status", "T-9999"], missing.io)).toBe(1);
    expect(missing.err.join("\n")).toContain("T-9999 not found");
  });

  it("renders review-free details for a run with denials and a last failure", () => {
    const text = renderTaskDetail(
      {
        record: {
          task: {
            id: "T-0009",
            tenantId: "local",
            projectId: "demo",
            source: "manual",
            kind: "feature",
            title: "Demo",
            description: "",
            attachments: [],
            priority: "normal",
            requestedBy: "operator",
            budgetUsd: 3,
            previews: { mode: "off" },
            language: "en",
            createdAt: "2026-12-06T00:00:00.000Z",
          },
          state: "blocked",
          note: "Analysis round 1 failed",
          updatedAt: "2026-12-06T00:00:00.000Z",
        },
        denied: [
          { step: "analyze", tool: "StructuredOutput", ruleId: "engine_permission", count: 2 },
        ],
      },
      ["Run: apptoria resume T-0009"],
    );
    expect(text).toContain("Spent: $0.00 of $3.00");
    expect(text).toContain(
      "Denied tool calls:\n  analyze: StructuredOutput x2 (engine_permission)",
    );
    expect(text.endsWith("Run: apptoria resume T-0009")).toBe(true);
  });
});
