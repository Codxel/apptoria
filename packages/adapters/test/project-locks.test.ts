import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FsLearnedBrain } from "../src/fs/fs-learned-brain.js";
import { FsProjectLocks } from "../src/fs/project-locks.js";

/** Milestone 5 test B2. */
describe("FsProjectLocks", () => {
  let dir: string;
  const ref = { tenantId: "local", projectId: "shop" };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "apptoria-locks-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("has one holder at a time per product and name", async () => {
    const locks = new FsProjectLocks({ dir: join(dir, "locks"), pollMs: 10 });
    const first = await locks.acquire(ref, "brain", 0);
    expect(first).toBeDefined();
    expect(existsSync(locks.path(ref, "brain"))).toBe(true);
    expect(await locks.acquire(ref, "brain", 50)).toBeUndefined();
    const other = await locks.acquire({ ...ref, projectId: "blog" }, "brain", 0);
    expect(other).toBeDefined();
    await first?.release();
    await other?.release();
    expect(existsSync(locks.path(ref, "brain"))).toBe(false);
  });

  it("waits and succeeds after the holder releases", async () => {
    const locks = new FsProjectLocks({ dir, pollMs: 10 });
    const first = await locks.acquire(ref, "brain", 0);
    setTimeout(() => void first?.release(), 60);
    const started = Date.now();
    const second = await locks.acquire(ref, "brain", 5_000);
    expect(second).toBeDefined();
    expect(Date.now() - started).toBeGreaterThanOrEqual(40);
    await second?.release();
  });

  it("takes over a stale lock of a dead pid", async () => {
    const locks = new FsProjectLocks({ dir, pollMs: 10 });
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      locks.path(ref, "brain"),
      JSON.stringify({ pid: 2147483646, createdAt: new Date().toISOString() }),
    );
    const lock = await locks.acquire(ref, "brain", 0);
    expect(lock).toBeDefined();
    expect(JSON.parse(readFileSync(locks.path(ref, "brain"), "utf8")).pid).toBe(process.pid);
    await lock?.release();
  });

  it("has a merge lock with its own file, independent of the brain lock (TG8)", async () => {
    const locks = new FsProjectLocks({ dir, pollMs: 10 });
    expect(locks.path(ref, "merge")).toBe(join(dir, "local--shop--merge.lock"));
    const brain = await locks.acquire(ref, "brain", 0);
    const merge = await locks.acquire(ref, "merge", 0);
    expect(brain).toBeDefined();
    expect(merge).toBeDefined();
    expect(await locks.acquire(ref, "merge", 30)).toBeUndefined();
    // Waits for the holder.
    setTimeout(() => void merge?.release(), 60);
    const next = await locks.acquire(ref, "merge", 5_000);
    expect(next).toBeDefined();
    await next?.release();
    await brain?.release();
    // A stale merge lock of a dead pid is taken over.
    writeFileSync(
      locks.path(ref, "merge"),
      JSON.stringify({ pid: 2147483646, createdAt: new Date().toISOString() }),
    );
    const taken = await locks.acquire(ref, "merge", 0);
    expect(taken).toBeDefined();
    expect(JSON.parse(readFileSync(locks.path(ref, "merge"), "utf8")).pid).toBe(process.pid);
    await taken?.release();
  });

  it("refuses ids that are not safe file name parts", () => {
    const locks = new FsProjectLocks({ dir });
    expect(() => locks.path({ tenantId: "local", projectId: "../x" }, "brain")).toThrow();
  });
});

describe("FsLearnedBrain", () => {
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "apptoria-learned-"));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("puts lessons under learned/brain and moves removed ones to learned/removed", async () => {
    const store = new FsLearnedBrain(root);
    expect(store.dir()).toBe(join(root, "brain"));
    await store.put("brain/lessons/2026-12-07-T-0001-x.md", "# X\n");
    const file = join(root, "brain", "lessons", "2026-12-07-T-0001-x.md");
    expect(readFileSync(file, "utf8")).toBe("# X\n");
    await store.remove("brain/lessons/2026-12-07-T-0001-x.md");
    expect(existsSync(file)).toBe(false);
    expect(readFileSync(join(root, "removed", "lessons", "2026-12-07-T-0001-x.md"), "utf8")).toBe(
      "# X\n",
    );
    await store.put("brain/lessons/2026-12-07-T-0001-x.md", "# X again\n");
    await store.remove("brain/lessons/2026-12-07-T-0001-x.md");
    expect(readFileSync(join(root, "removed", "lessons", "2026-12-07-T-0001-x-2.md"), "utf8")).toBe(
      "# X again\n",
    );
    await expect(store.remove("brain/lessons/missing.md")).resolves.toBeUndefined();
  });

  it("refuses anything but brain/lessons/<name>.md", async () => {
    const store = new FsLearnedBrain(root);
    for (const path of [
      "brain/security.md",
      "brain/lessons/../security.md",
      "brain/lessons/a/b.md",
      "lessons/x.md",
      "brain/decisions/0001-x.md",
    ]) {
      await expect(store.put(path, "x"), path).rejects.toThrow(/brain\/lessons/);
    }
  });
});
