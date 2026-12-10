import { describe, expect, it } from "vitest";
import factoryConfig from "../../../factory.config.js";
import { isSecretPath } from "../../hooks/src/secrets.js";
import { FactoryConfigSchema } from "../src/config.js";
import { loadRuntimeEnv } from "../src/env.js";
import { classifyFailureRecord, type FailureRecord } from "../src/failure-record.js";
import { assertClientSafe, findLeaks } from "../src/leak-filter.js";
import { type ApprovalReason, ApprovalReasonSchema, feedbackPlanReasons } from "../src/plan.js";
import {
  autoPreviewParts,
  checkPreviewSource,
  PREVIEW_DEFAULTS,
  type PreviewDueInput,
  PreviewFeedbackFileSchema,
  PreviewRequestSchema,
  PreviewSchema,
  pickPort,
  plannedPreviewsText,
  previewDue,
  previewEnv,
  previewLabel,
  previewSettings,
  renderFallbackNote,
  renderFeedbackForAnalysis,
  renderWhatToTest,
  resolvePreviewCommands,
} from "../src/preview.js";
import { ProjectVerifyConfigSchema } from "../src/project.js";
import { decideGate, GATE_BLOCKER_TEXT, gateTexts } from "../src/risk-gate.js";
import { frozenIncrementProblems, type Spec, specScopeChanged } from "../src/spec.js";
import { resolvePreviewConfig } from "../src/task.js";

const extraTerms = [...Object.values(factoryConfig.machines).flatMap((m) => [m.model, m.provider])];

describe("previewDue (K1)", () => {
  const base: PreviewDueInput = {
    enabled: true,
    config: { mode: "per_milestone" },
    unit: { kind: "increment", usable: true, isLast: false },
    requested: false,
    startOfToday: "2026-12-08T00:00:00.000Z",
  };
  const due = (over: Partial<PreviewDueInput>) => previewDue({ ...base, ...over });

  it("rule 1: previews off wins over a request", () => {
    expect(due({ enabled: false, requested: true })).toMatchObject({ due: false });
  });

  it("rule 2: a request is due in every mode, and for a fix unit", () => {
    for (const config of [
      { mode: "off" },
      { mode: "on_demand" },
      { mode: "daily" },
      { mode: "every_n_tasks", n: 5 },
    ] as const) {
      expect(due({ config, requested: true })).toMatchObject({ due: true, trigger: "on_demand" });
    }
    expect(
      due({ unit: { kind: "fix", usable: false, isLast: false }, requested: true }),
    ).toMatchObject({ due: true, trigger: "on_demand" });
  });

  it("rule 3: a fix unit is not due without a request", () => {
    expect(due({ unit: { kind: "fix", usable: true, isLast: true } }).due).toBe(false);
  });

  it("rule 4: off and on_demand are not due", () => {
    expect(due({ config: { mode: "off" } }).due).toBe(false);
    expect(due({ config: { mode: "on_demand" } }).due).toBe(false);
  });

  it("rule 5: per_milestone skips an increment that is not usable", () => {
    expect(due({})).toMatchObject({ due: true, trigger: "per_milestone" });
    expect(due({ unit: { kind: "increment", usable: false, isLast: false } }).due).toBe(false);
  });

  it("rule 6: daily, with a preview yesterday and one today", () => {
    const daily = { config: { mode: "daily" } } as const;
    expect(due(daily)).toMatchObject({ due: true, trigger: "daily" });
    expect(due({ ...daily, lastPreviewAt: "2026-12-07T23:59:59.000Z" }).due).toBe(true);
    expect(due({ ...daily, lastPreviewAt: "2026-12-08T09:00:00.000Z" }).due).toBe(false);
  });

  it("rule 7: every_n_tasks below and at n, never before the last increment", () => {
    const every = { config: { mode: "every_n_tasks", n: 2 } } as const;
    const last = { kind: "increment", usable: true, isLast: true } as const;
    expect(due({ ...every, unit: last, projectCount: 1 }).due).toBe(false);
    expect(due({ ...every, unit: last, projectCount: 2 })).toMatchObject({
      due: true,
      trigger: "every_n_tasks",
    });
    expect(due({ ...every, unit: { ...last, isLast: false }, projectCount: 5 }).due).toBe(false);
  });
});

describe("previewDue in mode auto (milestone 8 item 35)", () => {
  const base: PreviewDueInput = {
    enabled: true,
    config: { mode: "auto" },
    unit: { kind: "increment", usable: true, isLast: false },
    hasUi: true,
    requested: false,
    startOfToday: "2026-12-08T00:00:00.000Z",
  };
  const part = (index: number, total: number, usable = true) =>
    ({ kind: "increment", usable, isLast: index === total, index, total }) as const;
  /** Walks a plan as the orchestrator does: each due part becomes the newest preview. */
  const walk = (total: number, unusable: number[] = [], hasUi = true): number[] => {
    const parts: number[] = [];
    for (let index = 1; index <= total; index++) {
      const result = previewDue({
        ...base,
        hasUi,
        unit: part(index, total, !unusable.includes(index)),
        ...(parts.length > 0 ? { lastPreviewPart: parts.at(-1) as number } : {}),
      });
      if (result.due) {
        expect(result.trigger).toBe("auto");
        parts.push(index);
      }
    }
    return parts;
  };

  it("previews after every second part and after the last, once for a part that is both", () => {
    expect(walk(1)).toEqual([1]);
    expect(walk(2)).toEqual([2]);
    expect(walk(3)).toEqual([2, 3]);
    expect(walk(4)).toEqual([2, 4]);
    expect(walk(5)).toEqual([2, 4, 5]);
    expect(walk(6)).toEqual([2, 4, 6]);
  });

  it("gives no preview to a task without UI, and treats an unknown UI as none", () => {
    expect(walk(3, [], false)).toEqual([]);
    const { hasUi: _hasUi, ...noUi } = base;
    expect(previewDue({ ...noUi, unit: part(1, 1) }).due).toBe(false);
  });

  it("moves an intermediate preview to the next usable part; the last part is always due", () => {
    expect(walk(3, [2])).toEqual([3]);
    expect(walk(5, [2])).toEqual([3, 4, 5]);
    expect(walk(6, [2, 3])).toEqual([4, 6]);
    expect(walk(2, [2])).toEqual([2]);
    expect(walk(1, [1])).toEqual([1]);
  });

  it("does not repeat a slot an earlier preview covered", () => {
    expect(previewDue({ ...base, unit: part(2, 5), lastPreviewPart: 2 }).due).toBe(false);
    expect(previewDue({ ...base, unit: part(3, 5), lastPreviewPart: 2 }).due).toBe(false);
    expect(previewDue({ ...base, unit: part(4, 5), lastPreviewPart: 2 }).due).toBe(true);
  });

  it("keeps the earlier rules: off globally, a request, a fix round", () => {
    expect(previewDue({ ...base, enabled: false, unit: part(1, 1) }).due).toBe(false);
    expect(previewDue({ ...base, hasUi: false, requested: true })).toMatchObject({
      due: true,
      trigger: "on_demand",
    });
    expect(previewDue({ ...base, unit: { kind: "fix", usable: true, isLast: true } }).due).toBe(
      false,
    );
  });

  it("lists the parts a plan implies, and says it in words", () => {
    expect(autoPreviewParts(1)).toEqual([1]);
    expect(autoPreviewParts(2)).toEqual([2]);
    expect(autoPreviewParts(5)).toEqual([2, 4, 5]);
    expect(plannedPreviewsText({ mode: "auto" }, 3, true)).toBe("after part 2 and at the end");
    expect(plannedPreviewsText({ mode: "auto" }, 5, true)).toBe("after parts 2, 4, and at the end");
    expect(plannedPreviewsText({ mode: "auto" }, 2, true)).toBe("at the end");
    expect(plannedPreviewsText({ mode: "auto" }, 3)).toBe(
      "if the task changes UI: after part 2 and at the end",
    );
    expect(plannedPreviewsText({ mode: "auto" }, 3, false)).toBe("none (the task changes no UI)");
    expect(plannedPreviewsText({ mode: "per_milestone" }, 3, true)).toBeUndefined();
  });

  it("is the default mode of the preview settings and can be configured", () => {
    expect(previewSettings().defaultMode).toBe("auto");
    expect(previewSettings({ previews: { defaultMode: "by_kind" } }).defaultMode).toBe("by_kind");
    expect(
      FactoryConfigSchema.safeParse({ ...factoryConfig, previews: { defaultMode: "x" } }).success,
    ).toBe(false);
  });
});

describe("preview schemas (K2)", () => {
  const preview = {
    schemaVersion: 1,
    taskId: "T-0042",
    tenantId: "local",
    projectId: "demo",
    id: "P2",
    unitId: "I2",
    incrementId: "I2",
    incrementTitle: "Create orders",
    commitSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    trigger: "per_milestone",
    host: "local",
    status: "running",
    desired: "running",
    url: "http://localhost:4301",
    port: 4301,
    label: "Preview, not the final version - T-0042 P2 - 2026-12-08",
    sampleData: "seed_script",
    note: { source: "model" },
    checks: [{ name: "secret_files", status: "passed" }],
    requestedBy: "factory",
    requestedAt: "2026-12-08T10:00:00.000Z",
    expiresAt: "2026-12-22T10:00:00.000Z",
  };

  it("accepts a record and a URL with a path", () => {
    expect(PreviewSchema.parse(preview).id).toBe("P2");
    expect(PreviewSchema.parse({ ...preview, url: "http://localhost:4301/login" }).url).toBe(
      "http://localhost:4301/login",
    );
  });

  it("refuses another host, a query string, https, and a bad id", () => {
    for (const url of [
      "http://example.com:4301",
      "http://127.0.0.1:4301",
      "http://localhost:4301/?a=1",
      "https://localhost:4301",
    ]) {
      expect(PreviewSchema.safeParse({ ...preview, url }).success, url).toBe(false);
    }
    expect(PreviewSchema.safeParse({ ...preview, id: "X1" }).success).toBe(false);
    expect(PreviewSchema.safeParse({ ...preview, detail: "x".repeat(2001) }).success).toBe(false);
    expect(PreviewSchema.safeParse({ ...preview, extra: 1 }).success).toBe(false);
  });

  it("bounds the feedback and request files", () => {
    const entry = {
      id: "F1",
      at: "2026-12-08T10:00:00.000Z",
      by: "operator",
      role: "operator",
      text: "Orders need a delivery date",
    };
    const file = { schemaVersion: 1, taskId: "T-0042", previewId: "P2", entries: [entry] };
    expect(PreviewFeedbackFileSchema.parse(file).entries).toHaveLength(1);
    for (const bad of [
      { ...entry, text: "" },
      { ...entry, text: "x".repeat(4001) },
      { ...entry, id: "P1" },
      { ...entry, role: "admin" },
    ]) {
      expect(PreviewFeedbackFileSchema.safeParse({ ...file, entries: [bad] }).success).toBe(false);
    }
    expect(
      PreviewRequestSchema.safeParse({
        schemaVersion: 1,
        taskId: "T-0042",
        requestedBy: "operator",
        requestedAt: "2026-12-08T10:00:00.000Z",
      }).success,
    ).toBe(true);
    expect(
      PreviewRequestSchema.safeParse({
        schemaVersion: 1,
        taskId: "T-0042",
        requestedBy: "",
        requestedAt: "2026-12-08T10:00:00.000Z",
      }).success,
    ).toBe(false);
  });
});

describe("preview configuration (K3)", () => {
  it("takes the flag over the product over the kind default", () => {
    expect(resolvePreviewConfig({ mode: "daily" }, { mode: "off" }, "new_project")).toEqual({
      mode: "daily",
    });
    expect(resolvePreviewConfig(undefined, { mode: "on_demand" }, "new_project")).toEqual({
      mode: "on_demand",
    });
    expect(resolvePreviewConfig(undefined, { mode: "every_n_tasks", n: 3 }, "feature")).toEqual({
      mode: "every_n_tasks",
      n: 3,
    });
    expect(resolvePreviewConfig(undefined, undefined, "new_project")).toEqual({ mode: "auto" });
    expect(resolvePreviewConfig(undefined, {}, "feature")).toEqual({ mode: "auto" });
    expect(resolvePreviewConfig(undefined, {}, "feature", "by_kind")).toEqual({ mode: "off" });
    expect(resolvePreviewConfig(undefined, undefined, "new_project", "by_kind")).toEqual({
      mode: "per_milestone",
    });
    expect(resolvePreviewConfig(undefined, { mode: "auto" }, "feature", "off")).toEqual({
      mode: "auto",
    });
    expect(() => resolvePreviewConfig(undefined, { mode: "every_n_tasks" }, "feature")).toThrow(
      /needs n/,
    );
  });

  it("checks the brain/factory.json preview block", () => {
    const ok = ProjectVerifyConfigSchema.safeParse({
      preview: {
        mode: "every_n_tasks",
        n: 2,
        start: "npm run preview",
        seed: "npm run seed:preview",
        path: "/login",
        publicEnvPrefixes: ["NEXT_PUBLIC_"],
      },
    });
    expect(ok.success).toBe(true);
    for (const preview of [
      { mode: "every_n_tasks" },
      { other: 1 },
      { publicEnvPrefixes: ["next_public_"] },
      { publicEnvPrefixes: ["NEXT_PUBLIC"] },
      { path: "login" },
      { path: "/a?b=1" },
    ]) {
      expect(
        ProjectVerifyConfigSchema.safeParse({ preview }).success,
        JSON.stringify(preview),
      ).toBe(false);
    }
  });

  it("checks the config previews block", () => {
    const parse = (previews: unknown) =>
      FactoryConfigSchema.safeParse({ ...factoryConfig, previews });
    expect(parse({ maxRunning: 2, maxWorktrees: 4, portRange: [5000, 5010] }).success).toBe(true);
    expect(parse({ maxRunning: 7 }).success).toBe(false);
    expect(parse({ maxWorktrees: 2 }).success).toBe(false);
    expect(parse({ portRange: [5010, 5000] }).success).toBe(false);
    expect(parse({ portRange: [80, 90] }).success).toBe(false);
    expect(parse({ unknown: true }).success).toBe(false);
    expect(previewSettings({ previews: { maxRunning: 2 } })).toMatchObject({
      ...PREVIEW_DEFAULTS,
      maxRunning: 2,
      portRange: [4300, 4399],
    });
  });

  it("reads APPTORIA_PREVIEWS", () => {
    const off = (value?: string) =>
      loadRuntimeEnv(value === undefined ? {} : { APPTORIA_PREVIEWS: value }, "/h", "/f")
        .previewsOff;
    expect(off()).toBe(false);
    for (const v of ["0", "off", "OFF", "false"]) expect(off(v)).toBe(true);
    for (const v of ["1", "on", "true"]) expect(off(v)).toBe(false);
  });
});

describe("resolvePreviewCommands (K4)", () => {
  const scripts = {
    preview: "node server.js",
    dev: "next dev",
    start: "next start",
    "seed:preview": "node seed.js",
    seed: "node seed-all.js",
  };
  const base = {
    packageJson: { scripts },
    packageManager: "npm" as const,
    hasLockfile: true,
    hasPreviewMd: false,
  };

  it("follows the order of each row", () => {
    const factoryJson = {
      preview: { start: "node a.js", seed: "node b.js", install: "npm i --x" },
      verify: { install: "npm ci --y" },
      ui: { start: "npm run ui" },
    };
    expect(resolvePreviewCommands({ ...base, factoryJson })).toMatchObject({
      start: "node a.js",
      seed: "node b.js",
      install: "npm i --x",
      sources: { start: "preview.start", seed: "preview.seed", install: "preview.install" },
    });
    const noPreview = { verify: { install: "npm ci --y" }, ui: { start: "npm run ui" } };
    expect(resolvePreviewCommands({ ...base, factoryJson: noPreview })).toMatchObject({
      start: "npm run preview",
      seed: "npm run seed:preview",
      install: "npm ci --y",
    });
    const { preview: _p, "seed:preview": _s, ...rest } = scripts;
    expect(
      resolvePreviewCommands({ ...base, factoryJson: noPreview, packageJson: { scripts: rest } }),
    ).toMatchObject({ start: "npm run ui", seed: "npm run seed" });
    const { dev: _d, ...onlyStart } = rest;
    expect(resolvePreviewCommands({ ...base, packageJson: { scripts: rest } }).start).toBe(
      "npm run dev",
    );
    expect(resolvePreviewCommands({ ...base, packageJson: { scripts: onlyStart } })).toMatchObject({
      start: "npm run start",
      install: "npm ci",
      sources: { install: "package manager" },
    });
    // A package without dependencies installs nothing, as verification decides.
    expect(
      resolvePreviewCommands({
        ...base,
        packageJson: { scripts: onlyStart },
        hasDependencies: false,
      }).install,
    ).toBeUndefined();
    const { packageJson: _pkg, ...noPackage } = base;
    const none = resolvePreviewCommands(noPackage);
    expect(none.start).toBeUndefined();
    expect(none.install).toBeUndefined();
    expect(none.seed).toBeUndefined();
  });

  it("sets sampleData for the three cases", () => {
    expect(resolvePreviewCommands(base).sampleData).toBe("seed_script");
    expect(
      resolvePreviewCommands({
        ...base,
        packageJson: { scripts: { dev: "x" } },
        hasPreviewMd: true,
      }).sampleData,
    ).toBe("documented");
    expect(
      resolvePreviewCommands({ ...base, packageJson: { scripts: { dev: "x" } } }).sampleData,
    ).toBe("none");
  });

  it("uses each package manager", () => {
    const cases = [
      ["npm", true, "npm ci"],
      ["npm", false, "npm install"],
      ["pnpm", true, "pnpm install --frozen-lockfile"],
      ["yarn", true, "yarn install --frozen-lockfile"],
      ["bun", true, "bun install --frozen-lockfile"],
    ] as const;
    for (const [pm, lock, install] of cases) {
      const out = resolvePreviewCommands({ ...base, packageManager: pm, hasLockfile: lock });
      expect(out.install).toBe(install);
      expect(out.start).toBe(`${pm} run preview`);
    }
  });
});

describe("checkPreviewSource (K5)", () => {
  const secret = "s3cret-value-0123456789";
  const files = [".env", ".env.local", "keys/server.pem", ".env.example", "src/app.ts"];
  const patchOf = (path: string, line: string) =>
    `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+${line}\n`;

  it("lists secret files for deletion but not .env.example", () => {
    const out = checkPreviewSource({ files, patch: "", secrets: [secret], isSecretPath });
    expect(out.deleteFiles).toEqual([".env", ".env.local", "keys/server.pem"]);
    expect(out.checks).toEqual([
      expect.objectContaining({ name: "secret_files", status: "fixed" }),
      { name: "secret_values", status: "passed" },
    ]);
    expect(out.failed).toBeUndefined();
  });

  it("fails on a secret value and on a key pattern, naming the file and not the value", () => {
    const value = checkPreviewSource({
      files: ["src/app.ts"],
      patch: patchOf("src/app.ts", `const key = "${secret}";`),
      secrets: [secret],
      isSecretPath,
    });
    expect(value.failed?.reason).toBe("secret_in_source");
    expect(value.failed?.detail).toContain("src/app.ts");
    expect(value.failed?.detail).not.toContain(secret);
    const key = `ghp_${"a".repeat(30)}`;
    const shaped = checkPreviewSource({
      files: ["src/config.ts"],
      patch: patchOf("src/config.ts", `token: "${key}"`),
      secrets: [],
      isSecretPath,
    });
    expect(shaped.failed?.detail).toContain("src/config.ts");
    expect(JSON.stringify(shaped)).not.toContain(key);
  });

  it("passes a clean patch", () => {
    const out = checkPreviewSource({
      files: ["src/app.ts"],
      patch: patchOf("src/app.ts", "export const x = 1;"),
      secrets: [secret],
      isSecretPath,
    });
    expect(out.failed).toBeUndefined();
    expect(out.checks.map((c) => c.status)).toEqual(["passed", "passed"]);
  });
});

describe("previewLabel and previewEnv (K6)", () => {
  it("builds the label in both languages", () => {
    const input = { taskId: "T-0042", previewId: "P2", date: "2026-12-08" };
    expect(previewLabel({ ...input, language: "en" })).toBe(
      "Preview, not the final version - T-0042 P2 - 2026-12-08",
    );
    expect(previewLabel({ ...input, language: "es" })).toBe(
      "Vista previa, no es la versión final - T-0042 P2 - 2026-12-08",
    );
  });

  it("holds the six variables and their prefixed copies, no factory or provider name", () => {
    const env = previewEnv({
      label: "L",
      taskId: "T-0042",
      previewId: "P2",
      date: "2026-12-08",
      url: "http://localhost:4301",
      publicEnvPrefixes: ["NEXT_PUBLIC_"],
    });
    const names = [
      "APP_PREVIEW",
      "APP_PREVIEW_LABEL",
      "APP_PREVIEW_TASK",
      "APP_PREVIEW_ID",
      "APP_PREVIEW_DATE",
      "APP_PREVIEW_URL",
    ];
    expect(Object.keys(env).sort()).toEqual(
      [...names, ...names.map((n) => `NEXT_PUBLIC_${n}`)].sort(),
    );
    expect(env.APP_PREVIEW).toBe("1");
    expect(env.NEXT_PUBLIC_APP_PREVIEW_URL).toBe("http://localhost:4301");
    expect(Object.keys(env).some((k) => /APPTORIA_|ANTHROPIC_/.test(k))).toBe(false);
  });
});

describe("pickPort (K7)", () => {
  it("prefers the given port, else the lowest free one, else nothing", () => {
    expect(pickPort([4300, 4302], [], 4301)).toBe(4301);
    expect(pickPort([4300, 4302], [4301], 4301)).toBe(4300);
    expect(pickPort([4300, 4302], [4300], 5000)).toBe(4301);
    expect(pickPort([4300, 4302], [4300, 4301, 4302])).toBeUndefined();
  });
});

describe("note renderers (K8)", () => {
  const ctx = {
    taskId: "T-0042",
    previewId: "P2",
    date: "2026-12-08",
    incrementTitle: "Create orders",
  };
  const note = {
    summary: "You can now create orders.",
    steps: [{ title: "Create an order", action: "Open the orders page.", expected: "A form." }],
    limitations: ["Payments come later."],
  };

  it("renders both languages and the three sample data sentences, without a URL", () => {
    for (const language of ["en", "es"] as const) {
      for (const sampleData of ["seed_script", "documented", "none"] as const) {
        const text = renderWhatToTest(note, { ...ctx, language, sampleData });
        expect(text).not.toMatch(/https?:\/\//);
        expect(() => assertClientSafe(text, { extraTerms })).not.toThrow();
        expect(text).toContain("Create orders");
        expect(text).toContain("P2");
      }
    }
    const en = renderWhatToTest(note, { ...ctx, language: "en", sampleData: "none" });
    expect(en).toContain("# What to test: Create orders");
    expect(en).toContain("1. **Create an order**: Open the orders page. Expected: A form.");
    expect(en).toContain("This preview has no sample data. Create your own records to try it.");
    expect(en).toContain("## Not working yet\n- Payments come later.");
    expect(en).toContain("This is a preview, not the final version.");
    const es = renderWhatToTest(note, { ...ctx, language: "es", sampleData: "seed_script" });
    expect(es).toContain("# Qué probar: Create orders");
    expect(es).toContain("no la versión final");
  });

  it("keeps a PREVIEW.md excerpt that passes the filter and leaves out one that does not", () => {
    const good = renderWhatToTest(note, {
      ...ctx,
      language: "en",
      sampleData: "documented",
      previewMd: "Test users: ana@example.com (admin).",
      leakOptions: { extraTerms },
    });
    expect(good).toContain("Test users: ana@example.com");
    const bad = renderWhatToTest(note, {
      ...ctx,
      language: "en",
      sampleData: "documented",
      previewMd: "Built by claude with brain/decisions/0001.",
      leakOptions: { extraTerms },
    });
    expect(bad).not.toContain("Built by");
    expect(findLeaks(bad, { extraTerms })).toEqual([]);
  });

  it("writes the code note from the criteria", () => {
    for (const language of ["en", "es"] as const) {
      const text = renderFallbackNote({
        ...ctx,
        language,
        sampleData: "none",
        increment: { title: "Create orders", criteria: ["AC1", "AC2"], description: "A form." },
        criteria: [
          { id: "AC1", text: "Unit tests cover totals", checkedBy: "test" },
          { id: "AC2", text: "An order can be saved from the form", checkedBy: "manual" },
        ],
        notBuilt: [{ title: "Pay orders" }],
      });
      expect(text).toContain("1. An order can be saved from the form");
      expect(text).not.toContain("Unit tests cover totals");
      expect(text).toContain("- Pay orders");
      expect(text).toContain("Create orders. A form.");
      expect(() => assertClientSafe(text, { extraTerms })).not.toThrow();
    }
    const allTests = renderFallbackNote({
      ...ctx,
      language: "en",
      sampleData: "none",
      increment: { title: "Totals", criteria: ["AC1"] },
      criteria: [{ id: "AC1", text: "Totals add up", checkedBy: "test" }],
      notBuilt: [],
    });
    expect(allTests).toContain("1. Totals add up");
    expect(allTests).not.toContain("Not working yet");
  });
});

function spec(over: Partial<Spec> = {}): Spec {
  return {
    schemaVersion: 1,
    taskId: "T-0001",
    goal: "Orders",
    stack: { name: "web", reason: "default" },
    scope: ["orders list", "create orders"],
    outOfScope: ["payments"],
    acceptanceCriteria: [
      { id: "AC1", text: "List orders", checkedBy: "test", pointIds: [] },
      { id: "AC2", text: "Create an order", checkedBy: "test", pointIds: [] },
      { id: "AC3", text: "Edit an order", checkedBy: "test", pointIds: [] },
    ],
    increments: [
      { id: "I1", title: "List", criteria: ["AC1"], usable: true },
      { id: "I2", title: "Create", criteria: ["AC2"], usable: true },
      { id: "I3", title: "Edit", criteria: ["AC3"], usable: true, description: "Edit form" },
    ],
    affectedFiles: [],
    captures: [],
    sensitiveAreas: [],
    contradictsBrain: [],
    ...over,
  };
}

describe("frozenIncrementProblems and specScopeChanged (K9)", () => {
  const prev = spec();
  const incs = prev.increments;

  it("accepts a plan that keeps the built increments", () => {
    expect(frozenIncrementProblems(prev, spec(), 2)).toEqual([]);
  });

  it("reports a built increment removed, moved, renamed, or with other criteria", () => {
    const removed = spec({ increments: [incs[0], incs[2]] as Spec["increments"] });
    expect(frozenIncrementProblems(prev, removed, 2).join()).toMatch(/I2 .*missing/);
    const moved = spec({ increments: [incs[1], incs[0], incs[2]] as Spec["increments"] });
    expect(frozenIncrementProblems(prev, moved, 2).join()).toMatch(/moved/);
    const renamed = spec({
      increments: [incs[0], { ...incs[1], title: "Add" }, incs[2]] as Spec["increments"],
    });
    expect(frozenIncrementProblems(prev, renamed, 2).join()).toMatch(/I2 has another title/);
    const criteria = spec({
      increments: [
        incs[0],
        { ...incs[1], criteria: ["AC2", "AC3"] },
        incs[2],
      ] as Spec["increments"],
    });
    expect(frozenIncrementProblems(prev, criteria, 2).join()).toMatch(/another criteria list/);
  });

  it("reports a reworded or removed criterion of a built increment", () => {
    const reworded = spec({
      acceptanceCriteria: prev.acceptanceCriteria.map((c) =>
        c.id === "AC2" ? { ...c, text: "Create two orders" } : c,
      ),
    });
    expect(frozenIncrementProblems(prev, reworded, 2).join()).toMatch(/AC2 .*reworded/);
    // A criterion of an increment not built may change.
    const later = spec({
      acceptanceCriteria: prev.acceptanceCriteria.map((c) =>
        c.id === "AC3" ? { ...c, text: "Edit and delete" } : c,
      ),
    });
    expect(frozenIncrementProblems(prev, later, 2)).toEqual([]);
  });

  it("sees each kind of scope change", () => {
    expect(specScopeChanged(prev, spec(), 2)).toBe(false);
    expect(specScopeChanged(prev, spec({ scope: [" create orders", "orders list "] }), 2)).toBe(
      false,
    );
    const changes: Partial<Spec>[] = [
      { scope: ["orders list"] },
      { outOfScope: [] },
      {
        acceptanceCriteria: [
          ...prev.acceptanceCriteria,
          { id: "AC4", text: "Delivery date", checkedBy: "test", pointIds: [] },
        ],
      },
      { increments: [...incs, { id: "I4", title: "More", criteria: ["AC3"], usable: true }] },
      {
        increments: [
          incs[0],
          incs[1],
          { ...incs[2], criteria: ["AC2", "AC3"] },
        ] as Spec["increments"],
      },
      { sensitiveAreas: ["auth"] },
      { stack: { name: "other", reason: "x" } },
    ];
    for (const change of changes) {
      expect(specScopeChanged(prev, spec(change), 2), JSON.stringify(change)).toBe(true);
    }
    const described = spec({
      increments: [
        incs[0],
        incs[1],
        { ...incs[2], description: "Another text" },
      ] as Spec["increments"],
    });
    expect(specScopeChanged(prev, described, 2)).toBe(false);
  });
});

describe("feedbackPlanReasons and renderFeedbackForAnalysis (K10)", () => {
  it("drops an approved new_project, keeps a new auth, adds the scope reason only on a change", () => {
    const base: ApprovalReason[] = ["new_project", "auth"];
    expect(
      feedbackPlanReasons({ base, approvedBefore: ["new_project"], scopeChanged: false }),
    ).toEqual(["auth"]);
    expect(
      feedbackPlanReasons({
        base: ["new_project"],
        approvedBefore: ["new_project"],
        scopeChanged: false,
      }),
    ).toEqual([]);
    expect(
      feedbackPlanReasons({ base, approvedBefore: ["new_project"], scopeChanged: true }),
    ).toEqual(["auth", "feedback_changes_scope"]);
    expect(ApprovalReasonSchema.options.at(-1)).toBe("feedback_changes_scope");
  });

  it("keeps the texts verbatim and names the built increments", () => {
    const text = 'Orders need a "delivery" date\nand a note';
    const out = renderFeedbackForAnalysis(
      [{ previewId: "P2", text }],
      [{ id: "P2", incrementId: "I2", incrementTitle: "Create" }],
      spec(),
      3,
    );
    expect(out).toContain(text);
    expect(out).toContain('On preview P2 (increment I2 "Create", built and verified)');
    expect(out).toContain("Increments I1 to I3 are built and verified. Keep them as they are.");
    expect(out.startsWith("The requester tried previews of this task")).toBe(true);
    expect(renderFeedbackForAnalysis([{ previewId: "P1", text: "x" }], [], spec(), 1)).toContain(
      "Increment I1 is built and verified.",
    );
  });
});

describe("preview failures and the feedback blocker (K11)", () => {
  const rec = (code: string): Pick<FailureRecord, "kind" | "denied" | "code"> => ({
    kind: "preview_failed",
    denied: [],
    code,
  });

  it("classifies each code", () => {
    expect(classifyFailureRecord(rec("internal_error"))).toEqual({ class: "defect", rule: "D10" });
    for (const code of [
      "commit_missing",
      "worktree_failed",
      "install_failed",
      "no_free_port",
      "port_busy",
    ]) {
      expect(classifyFailureRecord(rec(code)), code).toEqual({ class: "environment", rule: "E4" });
    }
    for (const code of [
      "no_start_command",
      "seed_failed",
      "start_failed",
      "not_ready",
      "not_loopback",
      "secret_in_source",
    ]) {
      expect(classifyFailureRecord(rec(code)), code).toEqual({ class: "guidance", rule: "G6" });
    }
  });

  it("adds feedback_pending last, with a client-safe text", () => {
    const risk = {
      final: "low",
      rules: { level: "low" },
      model: { status: "ok" },
    } as unknown as Parameters<typeof decideGate>[0]["risk"];
    expect(
      decideGate({
        risk,
        headMatches: true,
        upToDate: true,
        autoMerge: false,
        feedbackPending: true,
      }).blockers,
    ).toEqual(["auto_merge_off", "feedback_pending"]);
    expect(
      decideGate({ risk, headMatches: true, upToDate: true, autoMerge: true }).conclusion,
    ).toBe("success");
    expect(GATE_BLOCKER_TEXT.feedback_pending).toBe("feedback on a preview has not been used");
    const texts = gateTexts({
      risk: "low",
      conclusion: "action_required",
      blockers: ["feedback_pending"],
    });
    expect(() => assertClientSafe(texts, { extraTerms })).not.toThrow();
    expect(texts.title).toContain("feedback on a preview has not been used");
  });
});
