import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
  BRAIN_PATH_PATTERN,
  ProjectVerifyConfigSchema,
  parseDecision,
  renderTemplate,
  StackProfileSchema,
  TEMPLATE_PLACEHOLDERS,
} from "../src/index.js";

/** K10, template parts (milestone 5 design 9.1, 9.2). */

const BRAIN = fileURLToPath(new URL("../../../brain/", import.meta.url));
const WEB = join(BRAIN, "templates", "web");
const VALUES = {
  projectId: "notes-app",
  projectName: "Notes",
  date: "2026-12-07",
  language: "es",
  operator: "Operator",
};

function filesUnder(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...filesUnder(dir, child));
    else out.push(child);
  }
  return out.sort();
}

const read = (rel: string) =>
  readFileSync(join(WEB, "files", ...rel.split("/")), "utf8").replace(/\r\n?/g, "\n");

describe("renderTemplate", () => {
  it("replaces every known placeholder, with or without spaces", () => {
    expect(
      renderTemplate(
        "{{projectName}} ({{ projectId }}), {{date}}, {{language}}, {{operator}}",
        VALUES,
      ),
    ).toBe("Notes (notes-app), 2026-12-07, es, Operator");
    expect(TEMPLATE_PLACEHOLDERS).toEqual([
      "projectId",
      "projectName",
      "date",
      "language",
      "operator",
    ]);
  });

  it("refuses an unknown placeholder and leaves other braces alone", () => {
    expect(() => renderTemplate("Hi {{client}} and {{ nope }}", VALUES)).toThrow(
      "Unknown template placeholder: {{client}}, {{nope}}",
    );
    expect(renderTemplate('{ "a": { "b": 1 } }', VALUES)).toBe('{ "a": { "b": 1 } }');
  });
});

describe("the web stack profile", () => {
  it("stack.json parses and names a profile that exists", () => {
    const profile = StackProfileSchema.parse(
      JSON.parse(readFileSync(join(WEB, "stack.json"), "utf8")),
    );
    expect(profile.id).toBe("web");
    expect(profile.profile).toMatch(BRAIN_PATH_PATTERN);
    expect(readFileSync(join(BRAIN, profile.profile.slice("brain/".length)), "utf8")).toContain(
      "decision 0004",
    );
    expect(() => StackProfileSchema.parse({ ...profile, extra: 1 })).toThrow();
    expect(() => StackProfileSchema.parse({ ...profile, id: "Web" })).toThrow();
  });

  it("has the files of design 9.2, all of which render", () => {
    expect(filesUnder(join(WEB, "files"))).toEqual(
      [
        ".gitignore",
        "README.md",
        "brain/README.md",
        "brain/architecture.md",
        "brain/conventions.md",
        "brain/decisions/0001-stack.md",
        "brain/factory.json",
        "brain/glossary.md",
        "brain/product.md",
        "brain/security.md",
        "brain/ui.md",
      ].sort(),
    );
    for (const rel of filesUnder(join(WEB, "files"))) {
      expect(() => renderTemplate(read(rel), VALUES)).not.toThrow();
    }
  });

  it("renders a factory.json the product config accepts, and an accepted decision", () => {
    const json = JSON.parse(renderTemplate(read("brain/factory.json"), VALUES));
    expect(ProjectVerifyConfigSchema.parse(json)).toMatchObject({
      stack: "web",
      ui: { enabled: true, start: "npm run dev", url: "http://localhost:3000" },
      risk: { critical: [] },
    });
    expect(json.verify).toBeUndefined();
    const decision = renderTemplate(read("brain/decisions/0001-stack.md"), VALUES);
    expect(parseDecision(decision, "project", "brain/decisions/0001-stack.md")).toMatchObject({
      id: "0001",
      status: "accepted",
      tags: ["stack", "web"],
    });
    expect(decision).toContain("- Author: Operator (apptoria new)");
    expect(renderTemplate(read("brain/conventions.md"), VALUES)).toContain(
      "## Learned conventions",
    );
    expect(renderTemplate(read("brain/glossary.md"), VALUES)).toContain("## Terms");
    expect(read(".gitignore").split("\n")).toEqual(
      expect.arrayContaining(["node_modules", ".next", "dist", "coverage", ".env*"]),
    );
  });

  it("keeps the three always-loaded files under 1,500 tokens together (6,000 characters)", () => {
    const chars = ["brain/product.md", "brain/architecture.md", "brain/conventions.md"]
      .map((rel) => renderTemplate(read(rel), VALUES).length)
      .reduce((a, b) => a + b, 0);
    expect(chars).toBeLessThan(6000);
  });
});
