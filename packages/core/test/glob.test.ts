import { describe, expect, it } from "vitest";
import { matchGlob } from "../src/glob.js";

describe("matchGlob (K6)", () => {
  it("reads brackets literally, so a Next.js route folder matches only itself (milestone 8 item 6)", () => {
    expect(matchGlob("app/orders/[id]/page.tsx", "app/orders/[id]/page.tsx")).toBe(true);
    expect(matchGlob("app/orders/i/page.tsx", "app/orders/[id]/page.tsx")).toBe(false);
    expect(matchGlob("app/docs/[...slug]/page.tsx", "app/docs/**")).toBe(true);
    expect(matchGlob("app/docs/[...slug]/page.tsx", "app/docs/[...slug]/")).toBe(true);
    expect(matchGlob("app/docs/x/page.tsx", "app/docs/[...slug]/")).toBe(false);
  });

  it("matches any number of segments with **", () => {
    expect(matchGlob("src/pricing/plan.ts", "src/pricing/**")).toBe(true);
    expect(matchGlob("src/pricing/a/b/c.ts", "src/pricing/**")).toBe(true);
    expect(matchGlob("src/pricingx/plan.ts", "src/pricing/**")).toBe(false);
    expect(matchGlob("db/schema.sql", "**/*.sql")).toBe(true);
    expect(matchGlob("schema.sql", "**/*.sql")).toBe(true);
    expect(matchGlob("a/b/c/d.ts", "a/**/d.ts")).toBe(true);
    expect(matchGlob("a/d.ts", "a/**/d.ts")).toBe(true);
  });

  it("keeps * and ? inside one segment", () => {
    expect(matchGlob("src/a.ts", "src/*.ts")).toBe(true);
    expect(matchGlob("src/x/a.ts", "src/*.ts")).toBe(false);
    expect(matchGlob("src/a1.ts", "src/a?.ts")).toBe(true);
    expect(matchGlob("src/a12.ts", "src/a?.ts")).toBe(false);
    expect(matchGlob("src/a/.ts", "src/a?.ts")).toBe(false);
  });

  it("reads a trailing slash as everything below", () => {
    expect(matchGlob("config/a/b.json", "config/")).toBe(true);
    expect(matchGlob("configx/a.json", "config/")).toBe(false);
  });

  it("escapes other characters, ignores case, and reads backslashes as slashes", () => {
    expect(matchGlob("src/a+b.ts", "src/a+b.ts")).toBe(true);
    expect(matchGlob("src/aab.ts", "src/a+b.ts")).toBe(false);
    expect(matchGlob("src/aXts", "src/a.ts")).toBe(false);
    expect(matchGlob("SRC/Pricing/Plan.ts", "src/pricing/**")).toBe(true);
    expect(matchGlob("src\\pricing\\plan.ts", "src/pricing/**")).toBe(true);
    expect(matchGlob("./src/a.ts", "src/a.ts")).toBe(true);
  });

  it("matches the whole path only", () => {
    expect(matchGlob("lib/src/a.ts", "src/*.ts")).toBe(false);
    expect(matchGlob("src/a.tsx", "src/*.ts")).toBe(false);
  });
});
