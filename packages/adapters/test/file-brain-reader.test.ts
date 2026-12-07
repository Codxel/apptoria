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
