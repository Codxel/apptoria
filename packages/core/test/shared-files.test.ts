import { describe, expect, it } from "vitest";
import { ProjectVerifyConfigSchema } from "../src/project.js";
import {
  combinePackageJson,
  lockfileCommands,
  onlyAddedLines,
  resolveSharedFiles,
  SHARED_FILE_DEFAULTS,
} from "../src/shared-files.js";

describe("resolveSharedFiles and the brain/factory.json schema (TK7)", () => {
  const paths = (rules: { path: string; rule: string }[]) =>
    rules.map((r) => `${r.path}:${r.rule}`);

  it("gives the web defaults with no config, a web stack, or an unknown stack", () => {
    const web = paths([...(SHARED_FILE_DEFAULTS.web ?? [])]);
    expect(paths(resolveSharedFiles(undefined))).toEqual(web);
    expect(paths(resolveSharedFiles({ stack: "web" }))).toEqual(web);
    expect(paths(resolveSharedFiles({ stack: "cargo" }))).toEqual(web);
    expect(web).toEqual([
      "package.json:package_json",
      "pnpm-lock.yaml:lockfile",
      "package-lock.json:lockfile",
      "yarn.lock:lockfile",
    ]);
  });

  it("sharedDefaults false keeps only the product's entries", () => {
    expect(
      paths(
        resolveSharedFiles({
          files: {
            sharedDefaults: false,
            shared: [{ path: "src/routes.ts", rule: "append_lines" }],
          },
        }),
      ),
    ).toEqual(["src/routes.ts:append_lines"]);
  });

  it("a product entry for a default path replaces its rule; a subfolder package.json is added", () => {
    const rules = paths(
      resolveSharedFiles({
        files: {
          shared: [
            { path: "./yarn.lock", rule: "append_lines" },
            { path: "apps\\web\\package.json", rule: "package_json" },
          ],
        },
      }),
    );
    expect(rules).toContain("yarn.lock:append_lines");
    expect(rules).not.toContain("yarn.lock:lockfile");
    expect(rules).toContain("apps/web/package.json:package_json");
    expect(rules.filter((r) => r.startsWith("yarn.lock"))).toHaveLength(1);
  });

  it("accepts stack and files in brain/factory.json and rejects unknown keys", () => {
    expect(
      ProjectVerifyConfigSchema.safeParse({
        stack: "web",
        files: {
          shared: [{ path: "src/index.ts", rule: "append_lines" }],
          sharedDefaults: true,
          turns: false,
          sync: false,
          regenerate: "node tools/lock.js",
        },
      }).success,
    ).toBe(true);
    expect(ProjectVerifyConfigSchema.safeParse({ files: { other: 1 } }).success).toBe(false);
    expect(
      ProjectVerifyConfigSchema.safeParse({ files: { shared: [{ path: "a", rule: "merge" }] } })
        .success,
    ).toBe(false);
    expect(ProjectVerifyConfigSchema.safeParse({ stack: "Web Stack" }).success).toBe(false);
    expect(ProjectVerifyConfigSchema.safeParse({ stacks: "web" }).success).toBe(false);
  });
});

const pkg = (over: Record<string, unknown> = {}) =>
  `${JSON.stringify({ name: "shop", version: "1.0.0", ...over }, null, 2)}\n`;

describe("combinePackageJson (TK8)", () => {
  it("combines a different dependency added by each side", () => {
    const base = pkg({ dependencies: { a: "^1.0.0" } });
    const ours = pkg({ dependencies: { a: "^1.0.0", right: "file:./vendor/right" } });
    const theirs = pkg({ dependencies: { a: "^1.0.0", left: "file:./vendor/left" } });
    const result = combinePackageJson({ base, ours, theirs });
    expect(result).toMatchObject({ ok: true, added: [{ section: "dependencies", key: "right" }] });
    if (!result.ok) return;
    expect(JSON.parse(result.text).dependencies).toEqual({
      a: "^1.0.0",
      left: "file:./vendor/left",
      right: "file:./vendor/right",
    });
  });

  it("takes the same dependency added by both with the same version once", () => {
    const base = pkg();
    const both = pkg({ dependencies: { zod: "^3.23.8" } });
    const result = combinePackageJson({ base, ours: both, theirs: both });
    expect(result).toMatchObject({ ok: true, added: [] });
    if (result.ok) expect(result.text).toBe(both);
  });

  it("refuses different versions, a script conflict, and a dependency in two sections", () => {
    const base = pkg();
    expect(
      combinePackageJson({
        base,
        ours: pkg({ dependencies: { zod: "^3.22.0" } }),
        theirs: pkg({ dependencies: { zod: "^3.23.8" } }),
      }),
    ).toEqual({
      ok: false,
      reason: "dependency_version_conflict",
      detail:
        "both sides added the dependency zod with different versions: ^3.22.0 here, ^3.23.8 on the default branch",
    });
    expect(
      combinePackageJson({
        base,
        ours: pkg({ scripts: { lint: "eslint ." } }),
        theirs: pkg({ scripts: { lint: "biome check ." } }),
      }),
    ).toMatchObject({ ok: false, reason: "script_conflict" });
    expect(
      combinePackageJson({
        base,
        ours: pkg({ dependencies: { zod: "^3.23.8" } }),
        theirs: pkg({ devDependencies: { zod: "^3.23.8" } }),
      }),
    ).toMatchObject({ ok: false, reason: "dependency_section_conflict" });
  });

  it("refuses a version bump, a removed key, or an edit outside the sections", () => {
    const base = pkg({ dependencies: { a: "^1.0.0" } });
    const theirs = pkg({ dependencies: { a: "^1.0.0", b: "^2.0.0" } });
    expect(
      combinePackageJson({ base, ours: pkg({ dependencies: { a: "^1.1.0" } }), theirs }),
    ).toEqual({
      ok: false,
      reason: "not_additions_only",
      detail: "this change changes dependencies.a",
    });
    expect(combinePackageJson({ base, ours: pkg({ dependencies: {} }), theirs })).toMatchObject({
      ok: false,
      reason: "not_additions_only",
    });
    expect(
      combinePackageJson({
        base,
        ours: pkg({ dependencies: { a: "^1.0.0" }, name: "store" }),
        theirs,
      }),
    ).toEqual({ ok: false, reason: "not_additions_only", detail: "this change changes name" });
    expect(
      combinePackageJson({
        base,
        ours: base,
        theirs: pkg({ version: "2.0.0", dependencies: { a: "^1.0.0" } }),
      }),
    ).toEqual({
      ok: false,
      reason: "not_additions_only",
      detail: "the default branch changes version",
    });
  });

  it("accepts a section that did not exist at the base, and a missing base", () => {
    const base = pkg();
    const result = combinePackageJson({
      base,
      ours: pkg({ devDependencies: { vitest: "^5.0.0" } }),
      theirs: pkg({ dependencies: { zod: "^3.23.8" } }),
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const parsed = JSON.parse(result.text);
      expect(parsed.devDependencies).toEqual({ vitest: "^5.0.0" });
      expect(parsed.dependencies).toEqual({ zod: "^3.23.8" });
    }
    const created = combinePackageJson({
      base: undefined,
      ours: '{"dependencies":{"a":"1"}}',
      theirs: '{"dependencies":{"b":"1"}}',
    });
    expect(created.ok).toBe(true);
  });

  it("keeps a sorted section sorted and appends to an unsorted one", () => {
    const base = pkg({ dependencies: { b: "1", d: "1" }, scripts: { z: "z", a: "a" } });
    const ours = pkg({
      dependencies: { b: "1", d: "1", c: "1" },
      scripts: { z: "z", a: "a", m: "m" },
    });
    const theirs = pkg({ dependencies: { b: "1", d: "1", a: "1" }, scripts: { z: "z", a: "a" } });
    const result = combinePackageJson({ base, ours, theirs });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = JSON.parse(result.text);
    // theirs is not sorted (b, d, a): appended.
    expect(Object.keys(parsed.dependencies)).toEqual(["b", "d", "a", "c"]);
    expect(Object.keys(parsed.scripts)).toEqual(["z", "a", "m"]);

    const sortedTheirs = pkg({ dependencies: { a: "1", b: "1", d: "1" } });
    const sortedBase = pkg({ dependencies: { b: "1", d: "1" } });
    const sorted = combinePackageJson({
      base: sortedBase,
      ours: pkg({ dependencies: { b: "1", d: "1", c: "1" } }),
      theirs: sortedTheirs,
    });
    expect(sorted.ok && Object.keys(JSON.parse(sorted.text).dependencies)).toEqual([
      "a",
      "b",
      "c",
      "d",
    ]);
  });

  it("keeps tab indentation, CRLF line endings, and the final newline of the default branch", () => {
    const tabbed = (o: Record<string, unknown>) =>
      `${JSON.stringify({ name: "x", ...o }, null, "\t").replace(/\n/g, "\r\n")}\r\n`;
    const result = combinePackageJson({
      base: tabbed({}),
      ours: tabbed({ dependencies: { a: "1" } }),
      theirs: tabbed({ dependencies: { b: "1" } }),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.text.endsWith("}\r\n")).toBe(true);
    expect(result.text).toContain('\r\n\t"dependencies": {\r\n\t\t"a": "1",\r\n\t\t"b": "1"');
    expect(result.text.replace(/\r\n/g, "").includes("\n")).toBe(false);

    const noNewline = combinePackageJson({
      base: '{"name":"x"}',
      ours: '{"name":"x","dependencies":{"a":"1"}}',
      theirs: '{"name":"x","dependencies":{"b":"1"}}',
    });
    expect(noNewline.ok && noNewline.text.endsWith("}")).toBe(true);
  });

  it("refuses text that is not a JSON object", () => {
    expect(combinePackageJson({ base: pkg(), ours: "{oops", theirs: pkg() })).toMatchObject({
      ok: false,
      reason: "invalid_json",
    });
    expect(combinePackageJson({ base: pkg(), ours: pkg(), theirs: "[1]" })).toMatchObject({
      ok: false,
      reason: "invalid_json",
    });
  });
});

describe("onlyAddedLines (TK9)", () => {
  const base = "a\nb\nc\n";
  it("accepts additions at the start, in the middle, and at the end", () => {
    expect(onlyAddedLines(base, "x\na\nb\nc\n")).toBe(true);
    expect(onlyAddedLines(base, "a\nb\nx\nc\n")).toBe(true);
    expect(onlyAddedLines(base, "a\nb\nc\nx\ny\n")).toBe(true);
  });
  it("refuses a removed or a changed line", () => {
    expect(onlyAddedLines(base, "a\nc\n")).toBe(false);
    expect(onlyAddedLines(base, "a\nB\nc\n")).toBe(false);
  });
  it("accepts anything over an empty or missing base", () => {
    expect(onlyAddedLines("", "x\n")).toBe(true);
    expect(onlyAddedLines(undefined, "x\n")).toBe(true);
  });
  it("compares lines without their line ending", () => {
    expect(onlyAddedLines("a\r\nb\r\n", "a\nx\nb\n")).toBe(true);
    expect(onlyAddedLines("a\nb\n", "a\r\nb\r\nc\r\n")).toBe(true);
  });
});

describe("lockfileCommands (TK13)", () => {
  it("regenerates with the product's package manager", () => {
    expect(lockfileCommands("npm")).toBe("npm install");
    expect(lockfileCommands("pnpm")).toBe("pnpm install --no-frozen-lockfile");
    expect(lockfileCommands("yarn")).toBe("yarn install");
    expect(lockfileCommands("bun")).toBe("bun install");
  });
});
