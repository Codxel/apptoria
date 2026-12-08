import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BRAIN_PATH_PATTERN } from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FileBrainReader, parseDecision } from "../src/fs/file-brain-reader.js";

function write(root: string, rel: string, text: string): void {
  const abs = join(root, ...rel.split("/"));
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, text);
}

const DECISION = `# 0004. Client app stack

- Status: accepted
- Date: 2026-12-05
- Scope: factory
- Tags: stack, frontend ,  backend

## Context
We need a default.

## Decision
Use Next.js with TypeScript
for every client app.

Second paragraph is ignored.

## Consequences
None.
`;

describe("FileBrainReader", () => {
  let tmp: string;
  let factoryBrainDir: string;
  let projectRoot: string;
  const reader = new FileBrainReader();

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "apptoria-brain-"));
    factoryBrainDir = join(tmp, "factory", "brain");
    projectRoot = join(tmp, "product");
    write(factoryBrainDir, "README.md", "# Brain\n");
    write(factoryBrainDir, "product.md", "# Product\n");
    write(factoryBrainDir, "architecture.md", "# Architecture\n");
    write(factoryBrainDir, "conventions.md", "# Conventions\n");
    write(factoryBrainDir, "security.md", "# Security\n");
    write(factoryBrainDir, "glossary.md", "# Glossary\n");
    write(factoryBrainDir, "decisions/0004-client-app-stack.md", DECISION);
    write(factoryBrainDir, "decisions/notes.md", "no header here\n");
    write(factoryBrainDir, "notes/extra.md", "# Extra\n");
    write(factoryBrainDir, "image.png", "binary");
    mkdirSync(projectRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("reads the factory layer and gives an empty project layer when there is no brain", async () => {
    const snap = await reader.snapshot({ factoryBrainDir, projectRoot });
    expect(snap.core.map((d) => d.path)).toEqual([
      "brain/product.md",
      "brain/architecture.md",
      "brain/conventions.md",
      "brain/security.md",
      "brain/glossary.md",
    ]);
    expect(snap.core.every((d) => d.layer === "factory")).toBe(true);
    expect(snap.core[0]?.text).toBe("# Product\n");
    expect(snap.decisions).toEqual([
      {
        layer: "factory",
        path: "brain/decisions/0004-client-app-stack.md",
        id: "0004",
        title: "Client app stack",
        status: "accepted",
        tags: ["stack", "frontend", "backend"],
        decision: "Use Next.js with TypeScript for every client app.",
      },
    ]);
    expect(snap.others).toEqual([
      { layer: "factory", path: "brain/README.md" },
      { layer: "factory", path: "brain/decisions/notes.md" },
      { layer: "factory", path: "brain/notes/extra.md" },
    ]);
  });

  it("reads the project layer and skips missing core files", async () => {
    write(projectRoot, "brain/product.md", "# Shop\n");
    write(projectRoot, "brain/decisions/0001-use-postgres.md", DECISION.replace("0004", "0001"));
    const snap = await reader.snapshot({ factoryBrainDir, projectRoot });
    const project = snap.core.filter((d) => d.layer === "project");
    expect(project).toEqual([{ layer: "project", path: "brain/product.md", text: "# Shop\n" }]);
    expect(snap.decisions.filter((d) => d.layer === "project").map((d) => d.id)).toEqual(["0001"]);
  });

  it("checks existence per layer and refuses escapes", async () => {
    write(projectRoot, "brain/product.md", "# Shop\n");
    const roots = { factoryBrainDir, projectRoot };
    expect(await reader.exists(roots, "factory", "brain/security.md")).toBe(true);
    expect(await reader.exists(roots, "project", "brain/security.md")).toBe(false);
    expect(await reader.exists(roots, "project", "brain/product.md")).toBe(true);
    expect(await reader.exists(roots, "factory", "brain/decisions/0004-client-app-stack.md")).toBe(
      true,
    );
    expect(await reader.exists(roots, "factory", "brain/decisions")).toBe(false);
    expect(await reader.exists(roots, "factory", "product.md")).toBe(false);
    expect(await reader.exists(roots, "factory", "brain/../brain/product.md")).toBe(true);
    expect(await reader.exists(roots, "factory", "brain/../../outside.md")).toBe(false);
  });

  it("lists every entry of both layers with titles, status, and tags", async () => {
    write(projectRoot, "brain/security.md", "Intro line\r\n# Shop security\r\nNo card data.\r\n");
    const entries = await reader.entries({ factoryBrainDir, projectRoot });
    expect(entries.map((e) => `${e.layer}:${e.path}`)).toEqual([
      "factory:brain/README.md",
      "factory:brain/architecture.md",
      "factory:brain/conventions.md",
      "factory:brain/decisions/0004-client-app-stack.md",
      "factory:brain/decisions/notes.md",
      "factory:brain/glossary.md",
      "factory:brain/notes/extra.md",
      "factory:brain/product.md",
      "factory:brain/security.md",
      "project:brain/security.md",
    ]);
    expect(entries[3]).toEqual({
      layer: "factory",
      path: "brain/decisions/0004-client-app-stack.md",
      title: "0004. Client app stack",
      status: "accepted",
      tags: ["stack", "frontend", "backend"],
      text: DECISION,
    });
    expect(entries[4]).toMatchObject({ title: "notes.md", tags: [] });
    expect(entries[4]?.status).toBeUndefined();
    expect(entries[9]).toMatchObject({ title: "Shop security", tags: [] });
  });

  it("parses CRLF decision files", () => {
    const parsed = parseDecision(DECISION.replaceAll("\n", "\r\n"), "factory", "brain/x.md");
    expect(parsed?.tags).toEqual(["stack", "frontend", "backend"]);
    expect(parsed?.decision).toBe("Use Next.js with TypeScript for every client app.");
  });

  it("reads this repository's brain folder", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const repoRoot = resolve(here, "..", "..", "..");
    const snap = await reader.snapshot({
      factoryBrainDir: join(repoRoot, "brain"),
      projectRoot: join(tmp, "product"),
    });
    expect(snap.core.map((d) => d.path)).toContain("brain/conventions.md");
    expect(snap.decisions.length).toBeGreaterThanOrEqual(14);
    for (const d of snap.decisions) {
      expect(d.path).toMatch(BRAIN_PATH_PATTERN);
      expect(d.id).toMatch(/^\d{4}$/);
      expect(d.status.length).toBeGreaterThan(0);
      expect(d.tags.length).toBeGreaterThan(0);
      expect(d.decision.length).toBeGreaterThan(0);
    }
    const first = snap.decisions.find((d) => d.id === "0001");
    expect(first?.title).toBe("The orchestrator is code; agents are steps");
    expect(first?.tags).toEqual(["architecture", "orchestrator"]);
    expect(snap.others).toContainEqual({ layer: "factory", path: "brain/README.md" });
  });
});

const LESSON = `# Run the tests with the test script

- Status: active
- Date: 2026-12-07
- Author: factory (task T-0001)
- Scope: project
- Applies to: builder, reviewers
- Tags: tests, commands
- Trigger: tool_denied builder Bash B13 4f9c21ab4f9c21ab

## Situation
The builder ran npx vitest.

## Guidance
Run the tests with "npm test".
Do not call the runner through npx.

## Evidence
- T-0001: Command npx vitest is not allowed
`;

describe("FileBrainReader lessons, templates, and the learned folder (milestone 5 B1)", () => {
  let tmp: string;
  let factoryBrainDir: string;
  let factoryLearnedDir: string;
  let projectRoot: string;
  const reader = new FileBrainReader();

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "apptoria-brain-m5-"));
    factoryBrainDir = join(tmp, "factory", "brain");
    factoryLearnedDir = join(tmp, "home", "learned", "brain");
    projectRoot = join(tmp, "product");
    write(factoryBrainDir, "security.md", "# Security\n");
    write(factoryBrainDir, "stacks/web.md", "# Web stack\n");
    write(factoryBrainDir, "templates/web/files/brain/product.md", "# {{projectName}}\n");
    write(factoryBrainDir, "templates/web/files/README.md", "# Template\n");
    write(
      factoryBrainDir,
      "lessons/2026-01-01-tracked.md",
      "# Tracked lesson\n\n## Guidance\nTracked wins.\n",
    );
    write(
      factoryLearnedDir,
      "lessons/2026-01-01-tracked.md",
      "# Learned copy\n\n## Guidance\nLearned loses.\n",
    );
    write(
      factoryLearnedDir,
      "lessons/2026-12-01-learned.md",
      "# Learned lesson\n\n- Status: active\n- Applies to: all\n\n## Guidance\nUse it everywhere.\n",
    );
    write(projectRoot, "brain/lessons/2026-12-07-T-0001-run-tests.md", LESSON);
    write(projectRoot, "brain/decisions/0001-x.md", "# 0001. X\n\n- Status: accepted\n");
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("parses lessons into lessons with status, tags, applies-to, trigger, and guidance", async () => {
    const snapshot = await reader.snapshot({ factoryBrainDir, projectRoot, factoryLearnedDir });
    expect(snapshot.lessons.find((l) => l.layer === "project")).toEqual({
      layer: "project",
      path: "brain/lessons/2026-12-07-T-0001-run-tests.md",
      title: "Run the tests with the test script",
      status: "active",
      date: "2026-12-07",
      appliesTo: ["builder", "reviewers"],
      tags: ["tests", "commands"],
      trigger: "4f9c21ab4f9c21ab",
      guidance: 'Run the tests with "npm test". Do not call the runner through npx.',
    });
    expect(snapshot.others.map((o) => o.path)).not.toContain(
      "brain/lessons/2026-12-07-T-0001-run-tests.md",
    );
    expect(snapshot.decisions.map((d) => d.path)).toEqual(["brain/decisions/0001-x.md"]);
  });

  it("skips templates/ in every call", async () => {
    const roots = { factoryBrainDir, projectRoot, factoryLearnedDir };
    const snapshot = await reader.snapshot(roots);
    const all = [
      ...snapshot.others.map((o) => o.path),
      ...(await reader.entries(roots)).map((e) => e.path),
    ];
    expect(all.some((p) => p.includes("templates/"))).toBe(false);
    expect(all).toContain("brain/stacks/web.md");
    expect(await reader.exists(roots, "factory", "brain/templates/web/files/README.md")).toBe(
      false,
    );
  });

  it("merges the learned folder into the factory layer, the tracked file winning", async () => {
    const roots = { factoryBrainDir, projectRoot, factoryLearnedDir };
    const factory = (await reader.snapshot(roots)).lessons.filter((l) => l.layer === "factory");
    expect(factory.map((l) => [l.path, l.title])).toEqual([
      ["brain/lessons/2026-01-01-tracked.md", "Tracked lesson"],
      ["brain/lessons/2026-12-01-learned.md", "Learned lesson"],
    ]);
    expect(await reader.exists(roots, "factory", "brain/lessons/2026-12-01-learned.md")).toBe(true);
    expect(await reader.exists(roots, "project", "brain/lessons/2026-12-01-learned.md")).toBe(
      false,
    );
    const entries = await reader.entries(roots);
    const learned = entries.find((e) => e.path === "brain/lessons/2026-12-01-learned.md");
    expect(learned).toMatchObject({ layer: "factory", title: "Learned lesson", status: "active" });
    const tracked = entries.find(
      (e) => e.layer === "factory" && e.path === "brain/lessons/2026-01-01-tracked.md",
    );
    expect(tracked?.text).toContain("Tracked wins.");
    const project = entries.find((e) => e.path === "brain/lessons/2026-12-07-T-0001-run-tests.md");
    expect(project).toMatchObject({ status: "active", tags: ["tests", "commands"] });
    // Without the learned folder, only the tracked brain is read.
    const plain = await reader.snapshot({ factoryBrainDir, projectRoot });
    expect(plain.lessons.filter((l) => l.layer === "factory")).toHaveLength(1);
    expect(
      await reader.exists(
        { factoryBrainDir, projectRoot },
        "factory",
        "brain/lessons/2026-12-01-learned.md",
      ),
    ).toBe(false);
  });
});
