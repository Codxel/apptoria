import type { BrainEntry } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { brainPathProblem } from "../src/paths.js";
import { closestPaths, scoreEntry, searchEntries, snippet, tokenize } from "../src/search.js";

const entry = (over: Partial<BrainEntry> & Pick<BrainEntry, "path">): BrainEntry => ({
  layer: "factory",
  title: "Untitled",
  tags: [],
  text: "",
  ...over,
});

describe("tokenize and score", () => {
  it("splits into lowercase word tokens", () => {
    expect(tokenize("SQL-injection, Ñandú 42!")).toEqual(["sql", "injection", "ñandú", "42"]);
  });

  it("gives 3 points per title or tag hit and caps body hits at 5 per token", () => {
    const e = entry({
      path: "brain/security.md",
      title: "Security rules",
      tags: ["security", "auth"],
      text: "security ".repeat(9),
    });
    expect(scoreEntry(e, ["security"])).toBe(3 + 3 + 5);
    expect(scoreEntry(e, ["auth"])).toBe(3);
    expect(scoreEntry(e, ["missing"])).toBe(0);
  });
});

describe("searchEntries", () => {
  const entries: BrainEntry[] = [
    entry({ path: "brain/security.md", title: "Security", text: "No secrets in logs." }),
    entry({
      path: "brain/decisions/0001-x.md",
      title: "0001. Use Postgres",
      tags: ["database", "stack"],
      status: "accepted",
      text: "Postgres for all data.",
    }),
    entry({ layer: "project", path: "brain/security.md", title: "Security", text: "Shop rules." }),
    entry({ path: "brain/glossary.md", title: "Glossary", text: "Nothing relevant." }),
  ];

  it("orders by score, then project before factory, then by path", () => {
    const { results, total } = searchEntries(entries, { query: "security" });
    expect(total).toBe(2);
    expect(results.map((r) => `${r.layer}:${r.path}`)).toEqual([
      "project:brain/security.md",
      "factory:brain/security.md",
    ]);
  });

  it("requires every given tag and filters by layer", () => {
    expect(searchEntries(entries, { query: "postgres", tags: ["Database"] }).total).toBe(1);
    expect(searchEntries(entries, { query: "postgres", tags: ["database", "x"] }).total).toBe(0);
    expect(searchEntries(entries, { query: "security", layer: "factory" }).results).toHaveLength(1);
  });

  it("reports status and tags, and honors the limit while counting the total", () => {
    const hit = searchEntries(entries, { query: "postgres" }).results[0];
    expect(hit).toMatchObject({ status: "accepted", tags: ["database", "stack"] });
    const limited = searchEntries(entries, { query: "security rules secrets", limit: 1 });
    expect(limited.results).toHaveLength(1);
    expect(limited.total).toBe(2);
  });

  it("cuts snippets to 240 characters around the first hit", () => {
    const text = `${"lorem ".repeat(100)}needle ${"ipsum ".repeat(100)}`;
    const cut = snippet(text, ["needle"]);
    expect(cut.length).toBe(240);
    expect(cut).toContain("needle");
    expect(cut.startsWith("...")).toBe(true);
    expect(cut.endsWith("...")).toBe(true);
    expect(snippet("short  text", ["x"])).toBe("short text");
    expect(snippet("a ".repeat(200), ["zzz"]).startsWith("a a")).toBe(true);
  });
});

describe("paths", () => {
  it("accepts brain entry paths and rejects traversal and other files", () => {
    expect(brainPathProblem("brain/decisions/0001-x.md")).toBeUndefined();
    for (const bad of [
      "brain/../secret.md",
      "brain/./security.md",
      "brain//security.md",
      "brain/security.txt",
      "src/index.md",
      "brain\\security.md",
      "/brain/security.md",
    ]) {
      expect(brainPathProblem(bad), bad).toBeDefined();
    }
  });

  it("suggests the closest known paths", () => {
    const known = ["brain/security.md", "brain/glossary.md", "brain/product.md", "brain/x.md"];
    expect(closestPaths("brain/securty.md", known)[0]).toBe("brain/security.md");
    expect(closestPaths("brain/securty.md", known)).toHaveLength(3);
  });
});
