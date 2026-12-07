import { describe, expect, it } from "vitest";
import { clipPatch, patchSections, splitPatch } from "../src/risk/patch.js";

const MODIFIED = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 3;
+++counter;
`;

const RENAMED = `diff --git a/src/Card.tsx b/src/NoteCard.tsx
similarity index 90%
rename from src/Card.tsx
rename to src/NoteCard.tsx
index 3333333..4444444 100644
--- a/src/Card.tsx
+++ b/src/NoteCard.tsx
@@ -1 +1 @@
-old
+new
`;

const PURE_RENAME = `diff --git a/src/Old.tsx b/src/New.tsx
similarity index 100%
rename from src/Old.tsx
rename to src/New.tsx
`;

const BINARY = `diff --git a/public/logo.png b/public/logo.png
new file mode 100644
index 0000000..5555555
Binary files /dev/null and b/public/logo.png differ
`;

const SPACES = `diff --git a/docs/my notes.md b/docs/my notes.md
new file mode 100644
index 0000000..6666666
--- /dev/null
+++ b/docs/my notes.md\t
@@ -0,0 +1 @@
+Hello
`;

const SPACES_DELETED = `diff --git a/docs/old notes.md b/docs/old notes.md
deleted file mode 100644
index 6666666..0000000
--- a/docs/old notes.md\t
+++ /dev/null
@@ -1 +0,0 @@
-Bye
`;

const QUOTED = `diff --git "a/src/say \\"hi\\".ts" "b/src/say \\"hi\\".ts"
new file mode 100644
index 0000000..7777777
--- /dev/null
+++ "b/src/say \\"hi\\".ts"
@@ -0,0 +1 @@
+export const hi = 1;
`;

describe("splitPatch (A2)", () => {
  it("returns the added lines per new path, counting a +++ line inside a hunk", () => {
    expect(splitPatch(MODIFIED)).toEqual({ "src/a.ts": ["const b = 3;", "++counter;"] });
  });

  it("attributes renames to the new path, with and without edits", () => {
    expect(splitPatch(RENAMED + PURE_RENAME)).toEqual({
      "src/NoteCard.tsx": ["new"],
      "src/New.tsx": [],
    });
  });

  it("gives a binary file no added lines", () => {
    expect(splitPatch(BINARY)).toEqual({ "public/logo.png": [] });
  });

  it("handles a file with spaces in its name, added or deleted", () => {
    expect(splitPatch(SPACES + SPACES_DELETED)).toEqual({
      "docs/my notes.md": ["Hello"],
      "docs/old notes.md": [],
    });
  });

  it("unquotes a quoted path", () => {
    expect(splitPatch(QUOTED)).toEqual({ 'src/say "hi".ts': ["export const hi = 1;"] });
  });

  it("leaves out a section it cannot attribute and keeps the others", () => {
    const odd = "diff --git a/x b/y z\nBinary files differ\n";
    expect(splitPatch(odd + MODIFIED)).toEqual({ "src/a.ts": ["const b = 3;", "++counter;"] });
  });

  it("returns nothing for an empty patch", () => {
    expect(splitPatch("")).toEqual({});
    expect(patchSections("")).toEqual([]);
  });
});

describe("clipPatch (A2)", () => {
  const patch = MODIFIED + RENAMED + SPACES;

  it("returns a patch that fits unchanged", () => {
    expect(clipPatch(patch, patch.length)).toEqual({ patch, patchTruncated: false, omitted: [] });
  });

  it("cuts on a file boundary and names the files left out", () => {
    const clipped = clipPatch(patch, MODIFIED.length + RENAMED.length + 10);
    expect(clipped).toEqual({
      patch: MODIFIED + RENAMED,
      patchTruncated: true,
      omitted: ["docs/my notes.md"],
    });
  });

  it("leaves out every later file once one does not fit", () => {
    const big = `${MODIFIED.trimEnd()}\n${"+x\n".repeat(100)}`;
    const clipped = clipPatch(SPACES + big + PURE_RENAME, SPACES.length + 50);
    expect(clipped.patch).toBe(SPACES);
    expect(clipped.omitted).toEqual(["src/a.ts", "src/New.tsx"]);
    expect(clipped.patchTruncated).toBe(true);
  });

  it("can keep no file at all", () => {
    expect(clipPatch(patch, 10)).toEqual({
      patch: "",
      patchTruncated: true,
      omitted: ["src/a.ts", "src/NoteCard.tsx", "docs/my notes.md"],
    });
  });

  it("never returns more than the limit", () => {
    for (let max = 0; max < patch.length; max += 37) {
      expect(clipPatch(patch, max).patch.length).toBeLessThanOrEqual(max);
    }
  });
});
