import { describe, expect, it } from "vitest";
import {
  type Capture,
  captureImageCount,
  capturePageName,
  captureProblems,
  captureRouteProblem,
  captureTargets,
  MAX_CAPTURES_PER_ROUND,
  sameCaptureTargets,
} from "../src/captures.js";
import { validateSpec } from "../src/spec.js";

/** Milestone 8 design items 1 and 2. */

const cap = (route: string, viewport: Capture["viewport"] = "both", note?: string): Capture => ({
  route,
  viewport,
  ...(note !== undefined ? { note } : {}),
});

describe("captureRouteProblem", () => {
  it("accepts concrete paths of the product", () => {
    for (const route of ["/", "/orders", "/orders/42", "/orders?tab=open", "/(shop)/cart"]) {
      expect(captureRouteProblem(route)).toBeUndefined();
    }
  });

  it("refuses a host, a relative path, .., a dynamic segment, and long routes", () => {
    expect(captureRouteProblem("orders")).toBe("must start with /");
    expect(captureRouteProblem("//evil.example.com/x")).toBe("must not name a host");
    expect(captureRouteProblem("/http://evil.example.com")).toBe("must not name a host");
    expect(captureRouteProblem("/a/../b")).toBe("must not contain .. or .");
    expect(captureRouteProblem("/a\\b")).toContain("backslashes");
    expect(captureRouteProblem("/a b")).toContain("spaces");
    expect(captureRouteProblem("/orders/[id]")).toContain("concrete path");
    expect(captureRouteProblem(`/${"a".repeat(200)}`)).toContain("200 characters");
    expect(captureRouteProblem(`/${"a".repeat(199)}`)).toBeUndefined();
  });
});

describe("captureImageCount", () => {
  it("counts images, not routes: both counts 2", () => {
    expect(captureImageCount([])).toBe(0);
    expect(captureImageCount([cap("/a"), cap("/b", "desktop"), cap("/c", "mobile")])).toBe(4);
  });
});

describe("capturePageName", () => {
  it("makes a safe file name part for nested routes and Windows", () => {
    expect(capturePageName("/")).toBe("home");
    expect(capturePageName("/orders/42")).toBe("orders-42");
    expect(capturePageName("/Orders/42/Edit?tab=a:b*c")).toBe("orders-42-edit-tab-a-b-c");
    expect(capturePageName("/(shop)/[x]\\y")).toBe("shop-x-y");
    expect(capturePageName("/café")).toBe("cafe");
    const long = capturePageName(`/${"abc/".repeat(40)}`);
    expect(long.length).toBeLessThanOrEqual(60);
    expect(long).not.toMatch(/[/\\:?*[\]]|-$/);
  });
});

describe("captureTargets", () => {
  it("uses the plan's captures with unique names and their viewports", () => {
    expect(
      captureTargets(
        [cap("/orders", "desktop"), cap("/orders/"), cap("/", "mobile")],
        [{ name: "x", path: "/x" }],
      ),
    ).toEqual([
      { name: "orders", path: "/orders", viewports: ["desktop"] },
      { name: "orders-2", path: "/orders/", viewports: ["desktop", "mobile"] },
      { name: "home", path: "/", viewports: ["mobile"] },
    ]);
  });

  it("falls back to ui.pages, then to /", () => {
    expect(captureTargets([], [{ name: "about", path: "/about" }])).toEqual([
      { name: "about", path: "/about", viewports: ["desktop", "mobile"] },
    ]);
    expect(captureTargets([], undefined)).toEqual([
      { name: "home", path: "/", viewports: ["desktop", "mobile"] },
    ]);
    expect(captureTargets([], [])).toEqual([
      { name: "home", path: "/", viewports: ["desktop", "mobile"] },
    ]);
  });

  it("compares two lists by name, path, and viewports", () => {
    const a = captureTargets([cap("/a"), cap("/b", "mobile")], undefined);
    expect(sameCaptureTargets(a, captureTargets([cap("/a"), cap("/b", "mobile")], undefined))).toBe(
      true,
    );
    expect(sameCaptureTargets(a, captureTargets([cap("/a"), cap("/b")], undefined))).toBe(false);
    expect(sameCaptureTargets(a, captureTargets([cap("/a")], undefined))).toBe(false);
    expect(sameCaptureTargets(undefined, a)).toBe(false);
  });
});

describe("captureProblems and validateSpec", () => {
  const criteria = [{ id: "AC1", text: "t", checkedBy: "test" as const, pointIds: [] }];
  const increments = [{ id: "I1", title: "x", criteria: ["AC1"], usable: true }];

  it(`refuses a plan over ${MAX_CAPTURES_PER_ROUND} images and names the limit`, () => {
    const five = ["/a", "/b", "/c", "/d", "/e"].map((r) => cap(r));
    const problems = validateSpec({ acceptanceCriteria: criteria, increments, captures: five });
    expect(problems).toEqual([expect.stringContaining("10 images; the limit is 8 per round")]);
    const four = ["/a", "/b", "/c", "/d"].map((r) => cap(r));
    expect(validateSpec({ acceptanceCriteria: criteria, increments, captures: four })).toEqual([]);
  });

  it("names a bad route with its index", () => {
    expect(captureProblems({ captures: [cap("/ok"), cap("x")], acceptanceCriteria: [] })).toEqual([
      'captures[1] route "x" must start with /',
    ]);
  });

  it("needs a captured route for every screenshot criterion and names both ways out", () => {
    const problems = captureProblems({
      captures: [cap("/orders")],
      acceptanceCriteria: [
        { id: "AC1", checkedBy: "screenshot" },
        { id: "AC2", checkedBy: "screenshot", route: "/missing" },
        { id: "AC3", checkedBy: "screenshot", route: "/orders" },
        { id: "AC4", checkedBy: "test", route: "/missing" },
      ],
    });
    expect(problems).toHaveLength(2);
    expect(problems[0]).toMatch(/^AC1 is checked by screenshot but names no route/);
    expect(problems[0]).toContain("or check it by test");
    expect(problems[0]).toContain("cannot be captured");
    expect(problems[1]).toMatch(/^AC2 .* "\/missing", which is not in captures/);
    expect(problems[1]).toContain("add it to captures or check the criterion by test");
  });

  it("applies to a spec without captures (older callers)", () => {
    expect(
      validateSpec({
        acceptanceCriteria: [{ id: "AC1", text: "t", checkedBy: "screenshot", pointIds: [] }],
        increments,
      }),
    ).toEqual([expect.stringContaining("AC1 is checked by screenshot but names no route")]);
  });
});
