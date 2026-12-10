import type { BrainEntry, BrainReader, BrainRoots } from "@apptoria/core";
import { describe, expect, it } from "vitest";
import { BRAIN_TOOL_NAMES, createBrainToolServer, MAX_READ_CHARS } from "../src/server.js";

const roots: BrainRoots = { factoryBrainDir: "/f/brain", projectRoot: "/p" };

function reader(entries: BrainEntry[]): BrainReader & { calls: number } {
  const r = {
    calls: 0,
    snapshot: async () => ({ core: [], decisions: [], others: [], lessons: [] }),
    exists: async () => false,
    entries: async () => {
      r.calls++;
      return entries;
    },
  };
  return r;
}

const ENTRIES: BrainEntry[] = [
  { layer: "factory", path: "brain/security.md", title: "Security", tags: [], text: "F rules" },
  { layer: "project", path: "brain/security.md", title: "Security", tags: [], text: "P rules" },
  { layer: "factory", path: "brain/product.md", title: "Product", tags: [], text: "F product" },
  { layer: "project", path: "brain/product.md", title: "Shop", tags: [], text: "P product" },
  { layer: "factory", path: "brain/glossary.md", title: "Glossary", tags: [], text: "Terms" },
  {
    layer: "factory",
    path: "brain/big.md",
    title: "Big",
    tags: [],
    text: "x".repeat(MAX_READ_CHARS + 10),
  },
];

function tools(entries = ENTRIES, searchLayer?: "factory" | "project") {
  const r = reader(entries);
  const server = createBrainToolServer({
    reader: r,
    roots,
    ...(searchLayer !== undefined ? { searchLayer } : {}),
  });
  const tool = (name: string) => {
    const t = server.tools.find((x) => x.name === name);
    if (!t) throw new Error(name);
    return t;
  };
  return { server, r, search: tool("brain_search"), read: tool("brain_read") };
}

describe("createBrainToolServer", () => {
  it("serves two read-only tools on the brain server", () => {
    const { server } = tools();
    expect(server.name).toBe("brain");
    expect(server.tools.map((t) => t.name)).toEqual(["brain_search", "brain_read"]);
    expect(server.tools.every((t) => t.readOnly)).toBe(true);
    expect(BRAIN_TOOL_NAMES).toEqual(["mcp__brain__brain_search", "mcp__brain__brain_read"]);
  });

  it("searches at call time and returns JSON", async () => {
    const { search, r } = tools();
    expect(r.calls).toBe(0);
    const out = await search.handler({ query: "security" });
    expect(r.calls).toBe(1);
    const parsed = JSON.parse(out.text) as { results: { layer: string; path: string }[] };
    expect(parsed.results[0]).toMatchObject({ layer: "project", path: "brain/security.md" });
    expect(out.isError).toBeUndefined();
  });

  it("rejects invalid search input", async () => {
    const { search } = tools();
    expect((await search.handler({ query: "" })).isError).toBe(true);
    expect((await search.handler({ query: "x", limit: 21 })).isError).toBe(true);
    expect((await search.handler({ query: "x", tags: Array(9).fill("t") })).isError).toBe(true);
  });

  it("reads the project entry first and mentions the factory one", async () => {
    const { read } = tools();
    const out = await read.handler({ path: "brain/product.md" });
    expect(out.text).toContain("P product");
    expect(out.text).not.toContain("F product");
    expect(out.text).toContain('read it with layer "factory"');
    const factory = await read.handler({ path: "brain/product.md", layer: "factory" });
    expect(factory.text).toContain("F product");
  });

  it("returns both layers of security.md and says the factory rules cannot be relaxed", async () => {
    const { read } = tools();
    const out = await read.handler({ path: "brain/security.md" });
    expect(out.text.indexOf("F rules")).toBeLessThan(out.text.indexOf("P rules"));
    expect(out.text).toContain("cannot be relaxed");
  });

  it("rejects traversal and non-Markdown paths", async () => {
    const { read } = tools();
    for (const path of ["brain/../.env.md", "brain/security.txt", "../brain/security.md"]) {
      const out = await read.handler({ path });
      expect(out.isError, path).toBe(true);
    }
  });

  it("cuts long text with a notice", async () => {
    const { read } = tools();
    const out = await read.handler({ path: "brain/big.md" });
    expect(out.text).toContain(`[Cut at ${MAX_READ_CHARS} characters`);
    expect(out.text.length).toBeLessThan(MAX_READ_CHARS + 200);
  });

  it("suggests the three closest paths for an unknown entry", async () => {
    const { read } = tools();
    const out = await read.handler({ path: "brain/securty.md" });
    expect(out.isError).toBe(true);
    expect(out.text).toContain("Closest paths: brain/security.md");
    expect(out.text.split(", ")).toHaveLength(3);
    const missing = await read.handler({ path: "brain/glossary.md", layer: "project" });
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain("in the project layer");
  });

  // Milestone 8 item 27: the builder and the reviewers search the project layer only.
  it("with searchLayer, searches that layer only and still reads any entry", async () => {
    const { search, read, server } = tools(ENTRIES, "project");
    expect(server.tools[0]?.description).toContain("of the project layer");
    const layersOf = (text: string) =>
      (JSON.parse(text) as { results: { layer: string }[] }).results.map((x) => x.layer);
    const all = await search.handler({ query: "security product rules" });
    expect(layersOf(all.text).length).toBeGreaterThan(0);
    expect(new Set(layersOf(all.text))).toEqual(new Set(["project"]));
    const asked = await search.handler({ query: "security", layer: "factory" });
    expect(layersOf(asked.text)).toEqual([]);
    const own = await search.handler({ query: "security", layer: "project" });
    expect(new Set(layersOf(own.text))).toEqual(new Set(["project"]));
    const security = await read.handler({ path: "brain/security.md" });
    expect(security.text).toContain("F rules");
  });
});
