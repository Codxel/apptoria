import { describe, expect, it } from "vitest";
import {
  type ClaimEntry,
  claimBlockers,
  entriesOverlap,
  type FileClaim,
  mergedTaskIds,
  normalizePlanPath,
  planClaimEntries,
  planValidity,
  renderReplanFeedback,
  renderTurnNote,
  type TurnChange,
  trackedFolderKeys,
} from "../src/turns.js";

const file = (path: string, source: ClaimEntry["source"] = "plan"): ClaimEntry => ({
  path,
  key: path.normalize("NFC").toLowerCase(),
  kind: "file",
  source,
});
const folder = (path: string): ClaimEntry => ({
  path,
  key: path.toLowerCase(),
  kind: "folder",
  source: "plan",
});

describe("normalizePlanPath (TK1)", () => {
  const ok = (raw: string, tracked: string[] = []) => {
    const n = normalizePlanPath(raw, tracked);
    if (!n.ok) throw new Error(`refused ${raw}: ${n.detail}`);
    return { path: n.path, key: n.key, kind: n.kind };
  };
  const reason = (raw: string) => {
    const n = normalizePlanPath(raw);
    return n.ok ? "ok" : n.reason;
  };

  it("normalizes backslashes, ./, //, and the folder marks", () => {
    expect(ok("src\\cart.ts")).toEqual({ path: "src/cart.ts", key: "src/cart.ts", kind: "file" });
    expect(ok("  ././src//api///orders.ts ")).toMatchObject({ path: "src/api/orders.ts" });
    expect(ok("src/api/")).toEqual({ path: "src/api", key: "src/api", kind: "folder" });
    expect(ok("src/api/*")).toMatchObject({ path: "src/api", kind: "folder" });
    expect(ok("src/api/**")).toMatchObject({ path: "src/api", kind: "folder" });
    expect(ok("src\\api\\")).toMatchObject({ path: "src/api", kind: "folder" });
  });

  it("refuses absolute paths, drive letters, .., .git, globs, control characters, and long paths", () => {
    expect(reason("/etc/passwd")).toBe("invalid");
    expect(reason("C:\\work\\a.ts")).toBe("invalid");
    expect(reason("c:/a.ts")).toBe("invalid");
    expect(reason("src/../../secret")).toBe("invalid");
    expect(reason(".git/config")).toBe("invalid");
    expect(reason("sub/.GIT/hooks")).toBe("invalid");
    expect(reason("src/*.ts")).toBe("invalid");
    expect(reason("src/**/a.ts")).toBe("invalid");
    expect(reason("src/{a,b}.ts")).toBe("invalid");
    expect(reason("src/a?.ts")).toBe("invalid");
    expect(reason("src/a\u0007.ts")).toBe("invalid");
    expect(reason(`src/${"a".repeat(400)}`)).toBe("invalid");
    expect(reason("   ")).toBe("invalid");
  });

  it("keeps Next.js route folders literal and refuses any other bracket (milestone 8 item 6)", () => {
    expect(ok("app/orders/[id]/page.tsx")).toEqual({
      path: "app/orders/[id]/page.tsx",
      key: "app/orders/[id]/page.tsx",
      kind: "file",
    });
    expect(ok("app/docs/[...slug]/page.tsx")).toMatchObject({ kind: "file" });
    expect(ok("app/shop/[[...slug]]/page.tsx")).toMatchObject({ kind: "file" });
    expect(ok("app/(marketing)/about/page.tsx")).toMatchObject({ kind: "file" });
    expect(ok("app/orders/[order_id-2]/")).toMatchObject({
      path: "app/orders/[order_id-2]",
      kind: "folder",
    });
    expect(reason("app/[a.b]/page.tsx")).toBe("invalid");
    expect(reason("app/[!x]/page.tsx")).toBe("invalid");
    expect(reason("app/x[id]/page.tsx")).toBe("invalid");
    expect(reason("app/[id].tsx")).toBe("invalid");
    expect(reason("app/[[id]]/page.tsx")).toBe("invalid");
    expect(reason("app/[...]/page.tsx")).toBe("invalid");
    expect(reason("app/[id]/*.tsx")).toBe("invalid");
    expect(reason("app/[id]/{a,b}.tsx")).toBe("invalid");
    expect(reason("app/[id]/a?.tsx")).toBe("invalid");
  });

  it("compares a route folder literally in claims", () => {
    const a = normalizePlanPath("app/orders/[id]/page.tsx");
    const b = normalizePlanPath("app/orders/[ID]/page.tsx");
    const folder = normalizePlanPath("app/orders/[id]/");
    if (!a.ok || !b.ok || !folder.ok) throw new Error("refused");
    expect(entriesOverlap(a, b)).toBe(true);
    expect(entriesOverlap(folder, a)).toBe(true);
    const other = normalizePlanPath("app/orders/i/page.tsx");
    if (!other.ok) throw new Error("refused");
    expect(entriesOverlap(a, other)).toBe(false);
  });

  it("refuses the repository root", () => {
    expect(reason(".")).toBe("repo_root");
    expect(reason("./")).toBe("repo_root");
    expect(reason("./*")).toBe("repo_root");
  });

  it("drops brain/ paths", () => {
    expect(reason("brain/conventions.md")).toBe("brain");
    expect(reason("Brain\\decisions\\0001.md")).toBe("brain");
    expect(reason("src/brain/model.ts")).toBe("ok");
  });

  it("keys are lower case NFC and keep the plan's letter case in the path", () => {
    const decomposed = "src/Cafe\u0301.ts";
    const n = ok(decomposed);
    expect(n.path).toBe(decomposed);
    expect(n.key).toBe("src/caf\u00e9.ts");
    expect(ok("src/Cart.ts").key).toBe(ok("src/cart.ts").key);
  });

  it("an existing folder named without a slash becomes a folder", () => {
    const tracked = ["src/api/orders.ts", "src/api/users.ts", "README.md"];
    expect(ok("src/api", tracked)).toMatchObject({ kind: "folder" });
    expect(ok("SRC/API", tracked)).toMatchObject({ kind: "folder" });
    expect(ok("src/api/orders.ts", tracked)).toMatchObject({ kind: "file" });
    expect(ok("src/apix", tracked)).toMatchObject({ kind: "file" });
    expect([...trackedFolderKeys(tracked)].sort()).toEqual(["src", "src/api"]);
  });
});

describe("planClaimEntries (TK2)", () => {
  it("drops shared files, brain paths, refusals, duplicates by key, and entries past the limit", () => {
    const result = planClaimEntries({
      affectedFiles: [
        "src/a.ts",
        "package.json",
        "brain/notes.md",
        "/abs.ts",
        ".",
        "SRC/A.ts",
        "src/b.ts",
        "src/c.ts",
      ],
      shared: ["package.json", "package-lock.json"],
      trackedFiles: [],
      maxEntries: 2,
    });
    expect(result.entries.map((e) => e.path)).toEqual(["src/a.ts", "src/b.ts"]);
    expect(result.entries.every((e) => e.source === "plan")).toBe(true);
    expect(result.dropped).toEqual([
      { path: "package.json", reason: "shared_file" },
      { path: "brain/notes.md", reason: "brain" },
      { path: "/abs.ts", reason: "invalid" },
      { path: ".", reason: "repo_root" },
      { path: "SRC/A.ts", reason: "duplicate" },
      { path: "src/c.ts", reason: "over_limit" },
    ]);
  });

  it("an empty list holds nothing; a package.json in a subfolder is not shared", () => {
    expect(
      planClaimEntries({ affectedFiles: [], shared: ["package.json"], trackedFiles: [] }),
    ).toEqual({ entries: [], dropped: [] });
    const sub = planClaimEntries({
      affectedFiles: ["apps/web/package.json"],
      shared: ["package.json"],
      trackedFiles: [],
    });
    expect(sub.entries.map((e) => e.path)).toEqual(["apps/web/package.json"]);
  });
});

describe("entriesOverlap (TK3)", () => {
  it("files overlap on equal keys, also with a different letter case", () => {
    expect(entriesOverlap(file("src/a.ts"), file("src/a.ts"))).toBe(true);
    expect(entriesOverlap(file("src/Cart.ts"), file("src/cart.ts"))).toBe(true);
    expect(entriesOverlap(file("src/a.ts"), file("src/b.ts"))).toBe(false);
  });

  it("a folder overlaps the files inside it, not a sibling with the same prefix", () => {
    expect(entriesOverlap(folder("src/api"), file("src/api/orders.ts"))).toBe(true);
    expect(entriesOverlap(file("src/api/orders.ts"), folder("src/api"))).toBe(true);
    expect(entriesOverlap(folder("src/api"), file("src/api2/x.ts"))).toBe(false);
    expect(entriesOverlap(folder("src/api"), file("src/api2"))).toBe(false);
    expect(entriesOverlap(folder("src/api"), file("lib/x.ts"))).toBe(false);
  });

  it("folders overlap when one holds the other, in either direction", () => {
    expect(entriesOverlap(folder("src"), folder("src/api"))).toBe(true);
    expect(entriesOverlap(folder("src/api"), folder("src"))).toBe(true);
    expect(entriesOverlap(folder("src/api"), folder("src/web"))).toBe(false);
  });

  it("two files in the same folder do not overlap", () => {
    expect(entriesOverlap(file("src/api/a.ts"), file("src/api/b.ts"))).toBe(false);
  });
});

describe("claimBlockers (TK4)", () => {
  const claim = (
    taskId: string,
    seq: number,
    status: FileClaim["status"],
    entries: ClaimEntry[],
    projectId = "shop",
  ) => ({ taskId, seq, status, entries, projectId });

  it("a later task waits behind a waiting task ahead, although the file is free now", () => {
    const t1 = claim("T-0001", 1, "holding", [file("a.ts")]);
    const t2 = claim("T-0002", 2, "waiting", [file("a.ts"), file("b.ts")]);
    const t3 = { taskId: "T-0003", projectId: "shop", seq: 3, entries: [file("b.ts")] };
    expect(claimBlockers(t3, [t1, t2])).toEqual([
      { taskId: "T-0002", seq: 2, status: "waiting", paths: ["b.ts"] },
    ]);
    expect(claimBlockers({ ...t2 }, [t1, t3 as never])).toEqual([
      { taskId: "T-0001", seq: 1, status: "holding", paths: ["a.ts"] },
    ]);
  });

  it("ignores released rows, other products, the task itself, and rows behind it", () => {
    const candidate = { taskId: "T-0005", projectId: "shop", seq: 5, entries: [file("a.ts")] };
    expect(
      claimBlockers(candidate, [
        claim("T-0001", 1, "released", [file("a.ts")]),
        claim("T-0002", 2, "holding", [file("a.ts")], "blog"),
        claim("T-0005", 5, "holding", [file("a.ts")]),
        claim("T-0006", 6, "holding", [file("a.ts")]),
      ]),
    ).toEqual([]);
  });

  it("lists the common paths and the blockers in line order", () => {
    const candidate = {
      taskId: "T-0009",
      projectId: "shop",
      entries: [file("src/api/a.ts"), file("src/b.ts"), file("docs/x.md")],
    };
    const blockers = claimBlockers(candidate, [
      claim("T-0004", 4, "holding", [file("src/b.ts")]),
      claim("T-0002", 2, "waiting", [folder("src/api")]),
    ]);
    expect(blockers.map((b) => [b.taskId, b.paths])).toEqual([
      ["T-0002", ["src/api/a.ts"]],
      ["T-0004", ["src/b.ts"]],
    ]);
  });
});

describe("planValidity (TK5)", () => {
  const change = (path: string, status: TurnChange["status"], oldPath?: string): TurnChange => ({
    path,
    status,
    additions: 1,
    deletions: 0,
    ...(oldPath ? { oldPath } : {}),
  });

  it("V1: a file entry deleted or renamed away", () => {
    expect(
      planValidity({
        entries: [file("src/cart.ts")],
        changes: [change("src/cart.ts", "deleted")],
        trackedAfter: [],
        by: "T-0041",
      }),
    ).toEqual(["src/cart.ts was deleted or renamed by T-0041"]);
    expect(
      planValidity({
        entries: [file("src/cart.ts")],
        changes: [change("src/basket.ts", "renamed", "src/cart.ts")],
        trackedAfter: ["src/basket.ts"],
      }),
    ).toEqual(["src/cart.ts was deleted or renamed on the default branch"]);
  });

  it("V2: a file the plan meant to create was created by another task", () => {
    expect(
      planValidity({
        entries: [file("src/coupon.ts")],
        changes: [change("src/coupon.ts", "added")],
        trackedAfter: ["src/coupon.ts"],
        by: "T-0041",
      }),
    ).toEqual(["src/coupon.ts was created by T-0041"]);
  });

  it("V3: a folder entry that lost all its files", () => {
    const reasons = planValidity({
      entries: [folder("src/legacy")],
      changes: [change("src/legacy/a.ts", "deleted"), change("src/legacy/b.ts", "deleted")],
      trackedAfter: ["src/new.ts"],
      by: "T-0041",
    });
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("src/legacy/");
  });

  it("stays valid for a modified file, a new file in a named folder, and an untouched plan", () => {
    expect(
      planValidity({
        entries: [file("src/cart.ts"), folder("src/api")],
        changes: [change("src/cart.ts", "modified"), change("src/api/new.ts", "added")],
        trackedAfter: ["src/cart.ts", "src/api/new.ts"],
      }),
    ).toEqual([]);
    expect(planValidity({ entries: [file("a.ts")], changes: [], trackedAfter: ["a.ts"] })).toEqual(
      [],
    );
  });
});

describe("renderTurnNote and renderReplanFeedback (TK6)", () => {
  const patchOf = (path: string, body: string) =>
    `diff --git a/${path} b/${path}\nindex 1..2 100644\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n${body}`;

  it("lists each changed file with who changed it, then the patch", () => {
    const note = renderTurnNote({
      changes: [{ path: "docs/guide.md", status: "modified", additions: 1, deletions: 0 }],
      patch: patchOf("docs/guide.md", " intro\n+one\n"),
      mergedTasks: [{ taskId: "T-0001", subject: "Add line one" }],
    });
    expect(note.text).toContain("- docs/guide.md: modified by T-0001 (Add line one), +1 -0");
    expect(note.text).toContain("+one");
    expect(note.truncated).toBe(false);
    expect(note.chars).toBe(note.text.length);
  });

  it("cuts each file at the per-file cap and the whole note at the total cap", () => {
    const big = Array.from({ length: 400 }, (_, i) => `+line ${i}`).join("\n");
    const perFile = renderTurnNote({
      changes: [{ path: "a.txt", status: "modified", additions: 400, deletions: 0 }],
      patch: patchOf("a.txt", big),
      mergedTasks: [],
      noteMaxFileChars: 500,
      noteMaxChars: 100_000,
    });
    expect(perFile.truncated).toBe(true);
    expect(perFile.text).toContain("open a.txt to see the rest");
    expect(perFile.text).toContain("on the default branch");

    const total = renderTurnNote({
      changes: ["a.txt", "b.txt", "c.txt"].map((path) => ({
        path,
        status: "modified" as const,
        additions: 400,
        deletions: 0,
      })),
      patch: ["a.txt", "b.txt", "c.txt"].map((p) => patchOf(p, big)).join("\n"),
      mergedTasks: [{ taskId: "T-0001" }, { taskId: "T-0002" }],
      noteMaxFileChars: 3000,
      noteMaxChars: 4000,
    });
    expect(total.truncated).toBe(true);
    expect(total.chars).toBeLessThanOrEqual(4100);
    expect(total.text).toContain("by T-0001, T-0002");
  });

  it("the replan feedback holds the reasons and keeps the scope", () => {
    const text = renderReplanFeedback(["src/cart.ts was deleted or renamed by T-0041"]);
    expect(text).toContain("- src/cart.ts was deleted or renamed by T-0041");
    expect(text).toContain("Keep the scope and the acceptance criteria");
  });

  it("reads task ids from merge subjects", () => {
    expect(
      mergedTaskIds([
        "Merge T-0041: Add a coupon",
        "chore: x",
        "Merge T-0041: again",
        "Merge T-0042: y",
      ]),
    ).toEqual(["T-0041", "T-0042"]);
  });
});
