import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  autoMergeConfig,
  buildStep,
  COPY_CHANGE_FILES,
  git,
  type Harness,
  makeHarness,
  ref,
  simpleHandlers,
  startTask,
} from "./helpers.js";

/**
 * `ensureWorkspace` installs the merge hooks the first time a task gets a worktree (milestone 4
 * design 8.2), and a product it cannot protect becomes one notice; the task goes on either way.
 * The hook's factory entry is a stub that would refuse every merge, so a merge that succeeds
 * also shows that factory-run git keeps the product's hooks off.
 */

const STUB = `import { appendFileSync } from "node:fs";
appendFileSync(new URL("./calls.txt", import.meta.url), "called\\n");
process.exit(2);
`;

describe("merge hooks installed by the first worktree (WP6)", { timeout: 120_000 }, () => {
  const harnesses: Harness[] = [];
  afterEach(async () => {
    for (const h of harnesses.splice(0)) await h.dispose();
  });

  const stubs: string[] = [];
  afterEach(() => {
    for (const dir of stubs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  async function harness(): Promise<{ h: Harness; stubDir: string }> {
    const stubDir = mkdtempSync(join(tmpdir(), "apptoria-gate-stub-"));
    stubs.push(stubDir);
    writeFileSync(join(stubDir, "main.mjs"), STUB);
    const h = await makeHarness({
      config: autoMergeConfig(),
      handlers: simpleHandlers(buildStep(COPY_CHANGE_FILES)),
      gateHook: {
        nodePath: process.execPath,
        cliEntry: join(stubDir, "main.mjs"),
        home: join(stubDir, "home"),
        prefix: "factory",
        enabled: true,
      },
    });
    harnesses.push(h);
    return { h, stubDir };
  }

  async function notices(h: Harness, id: string): Promise<{ note?: string; data?: unknown }[]> {
    const text = (await h.runLog.readText(ref(h, id), "events.jsonl")) ?? "";
    return text
      .split("\n")
      .filter((l) => l.trim())
      .map((l) => JSON.parse(l) as { type: string; note?: string; data?: unknown })
      .filter((e) => e.type === "notice");
  }

  it("installs both hooks, says nothing, and the factory's own merge runs no hook", async () => {
    const { h, stubDir } = await harness();
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("done");
    for (const name of ["pre-merge-commit", "post-merge"]) {
      const text = readFileSync(join(h.repo, ".git", "hooks", name), "utf8");
      expect(text).toContain(`# apptoria-risk-gate v1 ${name}`);
      expect(text).toContain("--tenant 'local' --project 'demo'");
    }
    expect(git(h.repo, "log", "-1", "--format=%s", "main")).toBe(
      `Merge ${id}: Add a greeting helper`,
    );
    expect(existsSync(join(stubDir, "calls.txt"))).toBe(false);
    expect(
      (await notices(h, id)).filter((n) => n.data && "mergeGate" in (n.data as object)),
    ).toEqual([]);
  });

  it("a foreign hook is left alone and reported once; the task still finishes", async () => {
    const { h } = await harness();
    const hooks = join(h.repo, ".git", "hooks");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(join(hooks, "pre-merge-commit"), "#!/bin/sh\nexit 0\n");
    const { id, record } = await startTask(h, "Change the welcome text");
    expect(record.state).toBe("done");
    expect(readFileSync(join(hooks, "pre-merge-commit"), "utf8")).toBe("#!/bin/sh\nexit 0\n");
    const gateNotices = (await notices(h, id)).filter(
      (n) => n.data && "mergeGate" in (n.data as object),
    );
    expect(gateNotices).toHaveLength(1);
    expect(gateNotices[0]?.data).toEqual({ mergeGate: "foreign_hook" });
    expect(gateNotices[0]?.note).toContain("Merge hooks not installed");
    expect(gateNotices[0]?.note).toContain("apptoria hooks install --print");
  });
});
