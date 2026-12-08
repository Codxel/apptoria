import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * X1 (milestone 4 design 13): the real hooks calling the real built CLI, in a real product repo,
 * on Linux and Windows. This is the check of the Git for Windows points the design could not
 * verify: a `#!/bin/sh` hook that runs `node.exe` from a quoted path with forward slashes, and
 * `GITHEAD_<sha>` set during `pre-merge-commit`. Needs `dist` (`pnpm typecheck` builds it);
 * required when CI is set (the daemon tests assert the build exists).
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = join(ROOT, "packages", "cli", "dist", "main.js");
const built = existsSync(MAIN);
const EXAMPLE_SCRIPT = join(ROOT, "examples", "fake-run", "script.json");

const MACHINES = [
  "normalizer",
  "supervisor",
  "builder",
  "previewNote",
  "securityReviewer",
  "uxReviewer",
  "uiReviewer",
  "codeReviewer",
  "approver",
  "riskClassifier",
  "brainWriter",
];

type Env = Record<string, string | undefined>;

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** Plain git with the product's hooks on, as the Operator runs it. */
function gitRun(cwd: string, ...args: string[]) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true });
  return { status: result.status, out: `${result.stdout}${result.stderr}` };
}

describe.skipIf(!built)("merge hooks with the real CLI (X1)", { timeout: 180_000 }, () => {
  let base: string;
  let repo: string;
  let home: string;
  let env: Env;

  function cli(args: string[]) {
    const result = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", MAIN, ...args],
      { cwd: ROOT, env, encoding: "utf8", timeout: 120_000, windowsHide: true },
    );
    return { status: result.status, out: `${result.stdout}${result.stderr}` };
  }

  function taskBranch(id: string): { branch: string; head: string } {
    const lines = git(
      repo,
      "for-each-ref",
      "--format=%(refname:short) %(objectname)",
      `refs/heads/factory/${id}-*`,
    ).split("\n");
    const [branch, head] = (lines[0] ?? "").split(" ");
    if (!branch || !head) throw new Error(`No branch for ${id}`);
    return { branch, head };
  }

  beforeAll(() => {
    // A space in the data folder and the product path, as on many Windows profiles.
    base = mkdtempSync(join(tmpdir(), "apptoria x1 "));
    repo = join(base, "demo app");
    home = join(base, "data home");
    mkdirSync(repo, { recursive: true });
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "config", "commit.gpgsign", "false");
    writeFileSync(
      join(repo, "package.json"),
      `${JSON.stringify({ name: "demo", private: true, type: "module", scripts: { test: "node --test" } })}\n`,
    );
    git(repo, "add", "-A");
    git(repo, "commit", "-m", "chore: init");
    const script = JSON.parse(readFileSync(EXAMPLE_SCRIPT, "utf8")) as Record<string, unknown[]>;
    const answered = script["supervisor:analyze"]?.[1] as { points: { id: string }[] };
    answered.points = answered.points.filter((p) => p.id !== "P4");
    script["supervisor:analyze"] = [answered];
    writeFileSync(join(base, "script.json"), JSON.stringify(script));
    const config = {
      machines: Object.fromEntries(
        MACHINES.map((m) => [
          m,
          { provider: "anthropic", model: "claude-opus-5-5", maxBudgetUsd: 1 },
        ]),
      ),
      limits: {
        taskBudgetUsd: 10,
        maxConcurrentTasks: 3,
        maxCiAttempts: 3,
        maxApprovalRounds: 3,
        maxTaskDurationMinutes: 300,
        answerReminderDays: 7,
        answerBlockDays: 14,
      },
    };
    writeFileSync(join(base, "config.mjs"), `export default ${JSON.stringify(config)};\n`);
    env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([k]) => !k.startsWith("APPTORIA_") && !k.startsWith("npm_") && !k.endsWith("_API_KEY"),
      ),
    );
    Object.assign(env, {
      APPTORIA_HOME: home,
      APPTORIA_AGENT_RUNNER: "fake",
      // Several tasks of one product with the same script: the milestone 1 to 6 scenarios, no turns,
      // and no merge-time sync (the approval merges the reviewed head as before).
      APPTORIA_TURNS: "off",
      APPTORIA_SYNC: "off",
      APPTORIA_FAKE_SCRIPT: join(base, "script.json"),
      APPTORIA_CONFIG: join(base, "config.mjs"),
    });
  });

  afterAll(() => {
    try {
      rmSync(base, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // Best effort: git object files can be read-only on Windows.
    }
  });

  it("refuses a hand merge, warns after a fast-forward, and stays out of an approved merge", () => {
    for (const id of ["T-0001", "T-0002"]) {
      const created = cli([
        "task",
        "add a health endpoint",
        "--repo",
        repo,
        "--no-input",
        "--foreground",
      ]);
      expect(created.out).toContain(`${id} is human_review`);
    }
    // The first task installed the hooks; reinstall them by hand as the Operator would.
    expect(cli(["hooks", "remove", "--all"]).status).toBe(0);
    const installed = cli(["hooks", "install", "--all"]);
    expect(installed.status).toBe(0);
    expect(installed.out).toContain("installed");
    expect(cli(["hooks", "status"]).out).toMatch(/: installed {2}/);

    const one = taskBranch("T-0001");
    const mainTip = git(repo, "rev-parse", "main");

    // A true merge of an uncleared task: refused by pre-merge-commit through the real CLI.
    const refused = gitRun(repo, "merge", "--no-ff", "--no-edit", one.branch);
    expect(refused.status, refused.out).not.toBe(0);
    expect(refused.out).toContain("ApptorIA risk gate: this merge is refused.");
    expect(refused.out).toContain(`T-0001 (${one.branch}): risk medium, not approved.`);
    expect(refused.out).toContain("apptoria approve T-0001");
    gitRun(repo, "merge", "--abort");
    expect(git(repo, "rev-parse", "main")).toBe(mainTip);

    // A fast-forward of the same task: not refused, warned, and one notice recorded.
    const ff = gitRun(repo, "merge", "--ff-only", one.branch);
    expect(ff.status, ff.out).toBe(0);
    expect(ff.out).toContain("without a passing risk gate");
    expect(ff.out).toContain("git reset --hard ORIG_HEAD");
    const notices = readFileSync(join(home, "runner", "notices.jsonl"), "utf8")
      .split("\n")
      .filter((l) => l.includes("by hand without a passing risk gate"));
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("T-0001");

    // The Operator approves the second task; the factory merges it with hooks off.
    const two = taskBranch("T-0002");
    const approved = cli(["approve", "T-0002"]);
    expect(approved.status, approved.out).toBe(0);
    expect(git(repo, "merge-base", "--is-ancestor", two.head, "main")).toBe("");
    const again = gitRun(repo, "merge", two.head);
    expect(again.status, again.out).toBe(0);
    expect(again.out).toContain("Already up to date");
    expect(again.out).not.toContain("ApptorIA risk gate");
  });
});
