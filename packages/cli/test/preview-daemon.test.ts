import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { isAlive, isPortFree, killTree } from "@apptoria/adapters";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * Milestone 6 X5 and X6 (design 15): the Done criterion through the real CLI and the background
 * runner, with `examples/fake-run/preview` and the fake engine, then a runner restart. They run the
 * built CLI, so they are required when CI is set, as the daemon tests are. No browser is opened:
 * every `--open` has `--no-browser`.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const MAIN = join(ROOT, "packages", "cli", "dist", "main.js");
const built = existsSync(MAIN);
const EXAMPLE = join(ROOT, "examples", "fake-run", "preview");
const COMMENT = "Orders need a delivery date";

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

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", args, { cwd, stdio: "ignore" });
}

function canListen(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => resolvePromise(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolvePromise(true)));
  });
}

/**
 * A range of 21 free ports in a band of its own (24000 to 27999), so the preview
 * tests of other files, which run at the same time, never pick a port of the daemon test. A port the
 * OS hands out is not used: Windows hands them out in sequence, so ranges built from them
 * overlap.
 */
async function freeRange(): Promise<[number, number]> {
  for (let i = 0; i < 50; i++) {
    const from = 24000 + 25 * Math.floor(Math.random() * 159);
    let free = true;
    for (let port = from; free && port <= from + 20; port++) free = await canListen(port);
    if (free) return [from, from + 20];
  }
  throw new Error("no free port range in 24000-27999");
}

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const { port, pathname } = new URL(url);
    const req = request({ host: "127.0.0.1", port: Number(port), path: pathname }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () =>
        resolvePromise({ status: res.statusCode ?? 0, body: body.replace(/\r\n/g, "\n") }),
      );
    });
    req.on("error", reject);
    req.end();
  });
}

async function waitFor(
  what: string,
  check: () => boolean | Promise<boolean>,
  timeoutMs = 90_000,
  detail?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for ${what}${detail ? ` (${detail()})` : ""}`);
}

it.skipIf(!process.env.CI)(
  "has the built CLI in CI, so the preview daemon tests never skip",
  () => {
    expect(built).toBe(true);
  },
);

type Row = { preview_id: string; status: string; url: string | null; port: number | null };

describe.skipIf(!built)(
  "previews through the CLI and the runner (X5, X6)",
  { timeout: 300_000 },
  () => {
    let base: string;
    let home: string;
    let repo: string;
    let env: Env;

    beforeAll(async () => {
      base = mkdtempSync(join(tmpdir(), "apptoria-preview-daemon-"));
      home = join(base, "home");
      repo = join(base, "preview-app");
      cpSync(join(EXAMPLE, "app"), repo, { recursive: true });
      git(repo, "init", "-b", "main");
      git(repo, "config", "user.name", "Test");
      git(repo, "config", "user.email", "test@example.com");
      git(repo, "config", "commit.gpgsign", "false");
      git(repo, "add", "-A");
      git(repo, "commit", "-m", "chore: start");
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
        runner: { pollMs: 200, crashRetrySeconds: 0 },
        previews: { portRange: await freeRange(), openWaitMs: 60_000 },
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
        APPTORIA_FAKE_SCRIPT: join(EXAMPLE, "script-1.json"),
        APPTORIA_CONFIG: join(base, "config.mjs"),
      });
    });

    afterAll(async () => {
      cli(["runner", "stop", "--now", "--wait", "20"]);
      const pids = [
        ...query<{ pid: number }>("SELECT pid FROM runners"),
        ...query<{ pid: number | null }>("SELECT pid FROM task_leases WHERE pid IS NOT NULL"),
        ...query<{ pid: number | null }>("SELECT pid FROM previews WHERE pid IS NOT NULL"),
      ]
        .map((r) => r.pid as number)
        .filter((pid) => pid !== process.pid && isAlive(pid));
      await Promise.all(pids.map((pid) => killTree(pid)));
      await waitFor("the factory processes to end", () => pids.every((p) => !isAlive(p)), 20_000);
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      } catch {
        // Best effort: a Windows file can stay locked for a moment after its process ended.
      }
    });

    function cli(args: string[], extraEnv: Env = {}, timeout = 120_000) {
      const result = spawnSync(
        process.execPath,
        ["--disable-warning=ExperimentalWarning", MAIN, ...args],
        { cwd: ROOT, env: { ...env, ...extraEnv }, encoding: "utf8", timeout, windowsHide: true },
      );
      return {
        status: result.status,
        out: `${result.stdout}${result.stderr}`.replace(/\r\n/g, "\n"),
      };
    }

    function query<T>(sql: string, ...params: string[]): T[] {
      if (!existsSync(join(home, "factory.db"))) return [];
      const db = new DatabaseSync(join(home, "factory.db"));
      try {
        db.exec("PRAGMA busy_timeout = 5000");
        return db.prepare(sql).all(...params) as T[];
      } finally {
        db.close();
      }
    }

    const rows = () =>
      query<Row>(
        "SELECT preview_id, status, url, port FROM previews WHERE task_id = 'T-0001' ORDER BY preview_id",
      );
    const rowsText = () =>
      rows()
        .map((r) => `${r.preview_id} ${r.status} ${r.url ?? ""}`)
        .join("; ");
    const running = (ids: string[]) => () =>
      ids.every((id) => rows().find((r) => r.preview_id === id)?.status === "running");
    const urlOf = (id: string) => rows().find((r) => r.preview_id === id)?.url as string;
    const label = (id: string) => `Preview, not the final version - T-0001 ${id} - `;
    const steps = [
      "Step one: the order list",
      "Step two: the customer of each order",
      "Step three: the total of all orders",
    ];

    it("X5: three previews answer with three contents, and a comment on P2 reaches the analysis", async () => {
      const started = cli(["runner", "start"]);
      expect(started.status, started.out).toBe(0);
      const created = cli([
        "task",
        "an order list in three steps",
        "--repo",
        repo,
        "--kind",
        "new_project",
        // Milestone 8 item 35: the default is auto now; this scenario is about per_milestone.
        "--previews",
        "per_milestone",
        "--foreground",
        "--no-input",
      ]);
      expect(created.status, created.out).toBe(0);
      expect(created.out).toContain("previews: per_milestone");
      expect(created.out).toContain("T-0001 is plan_review");
      const approved = cli(["plan", "T-0001", "--approve", "--foreground"]);
      expect(approved.status, approved.out).toBe(2);
      expect(approved.out).toContain("T-0001 is blocked: CI failed 3 times");
      await waitFor("P1 and P2 running", running(["P1", "P2"]), 120_000, rowsText);
      for (const [i, id] of ["P1", "P2"].entries()) {
        const page = await get(urlOf(id));
        expect(page.status).toBe(200);
        expect(page.body).toContain(label(id));
        expect(page.body).toContain(steps[i]);
        if (i === 0) expect(page.body).not.toContain(steps[1]);
      }
      const listed = cli(["preview", "T-0001"]);
      expect(listed.out).toContain("Previews of T-0001 (per_milestone): 2 running");
      expect(listed.out).toMatch(/Open it: .*apptoria preview T-0001 --open P2/);

      const feedback = cli(["preview", "T-0001", "--feedback", COMMENT, "--on", "P2"]);
      expect(feedback.status, feedback.out).toBe(0);
      expect(feedback.out).toContain("Feedback P2/F1 on T-0001 recorded.");
      const resumed = cli(["resume", "T-0001", "--foreground", "--no-input"], {
        APPTORIA_FAKE_SCRIPT: join(EXAMPLE, "script-2.json"),
      });
      expect(resumed.status, resumed.out).toBe(0);
      expect(resumed.out).toContain("Feedback P2/F1 goes into the analysis (round 2)");
      expect(resumed.out).toContain("T-0001 is plan_review: feedback_changes_scope");
      const input = readFileSync(
        join(home, "runs", "T-0001", "00-analysis", "round-2", "input.json"),
        "utf8",
      );
      expect(JSON.parse(input).pendingFeedback).toContain(COMMENT);

      await waitFor("P1, P2, and P3 running", running(["P1", "P2", "P3"]), 120_000, rowsText);
      const bodies = await Promise.all(["P1", "P2", "P3"].map((id) => get(urlOf(id))));
      expect(new Set(bodies.map((b) => b.body)).size).toBe(3);
      expect(bodies[2]?.body).toContain(steps[2]);
      expect(bodies[2]?.body).toContain(label("P3"));
      const status = cli(["status"]);
      expect(status.out).toContain("Previews running (3)");
      expect(status.out).toMatch(/previews: 3 of 3\)/);

      const ports = rows().map((r) => r.port as number);
      const stopped = cli(["runner", "stop"]);
      expect(stopped.status, stopped.out).toBe(0);
      expect(stopped.out).toContain("The runner stopped.");
      expect(stopped.out).toContain("3 previews stopped with the runner.");
      await waitFor(
        "the preview ports to be free",
        async () => {
          for (const port of ports) if (!(await isPortFree(port))) return false;
          return true;
        },
        20_000,
      );
    });

    it("X6: after a restart the previews show stopped, and --open starts one again", async () => {
      const started = cli(["runner", "start"]);
      expect(started.status, started.out).toBe(0);
      const listed = cli(["preview", "T-0001"]);
      expect(listed.out).toContain("Previews of T-0001 (per_milestone): 3 stopped");
      expect(listed.out).toMatch(
        /P2 {2}I2 {2}stopped \(runner_stopped\) .*restart: .*apptoria preview T-0001 --open P2/,
      );
      const opened = cli(["preview", "T-0001", "--open", "P2", "--no-browser"]);
      expect(opened.status, opened.out).toBe(0);
      expect(opened.out).toContain("Starting P2 of T-0001 ...");
      const url = /P2 of T-0001: (http:\/\/localhost:\d+)/.exec(opened.out)?.[1] as string;
      expect(url).toBeDefined();
      const page = await get(url);
      expect(page.body).toContain(label("P2"));
      expect(page.body).toContain(steps[1]);
      expect(query("SELECT 1 FROM previews WHERE status = 'running'")).toHaveLength(1);
      const stopped = cli(["runner", "stop"]);
      expect(stopped.out).toContain("1 preview stopped with the runner.");
    });
  },
);
