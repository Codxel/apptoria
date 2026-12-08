import { existsSync, readFileSync, rmSync } from "node:fs";
import { request } from "node:http";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import {
  type PreviewHandle,
  type PreviewStartInput,
  type Project,
  resolvePreviewCommands,
  type Workspace,
} from "@apptoria/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LocalGitProjectHost } from "../src/git/local-git-project-host.js";
import { externalIpv4, isPortFree } from "../src/preview/free-port.js";
import { LocalPreviewHost } from "../src/preview/local-preview-host.js";
import { startDevServer } from "../src/screenshots/dev-server.js";
import { browserCommand, LocalUrlOpener } from "../src/system/open-url.js";
import { sh, tempBase, writeIn } from "./git-helpers.js";
import { previewRepo } from "./preview-repo.js";

const LABEL = "Preview, not the final version - T-0001 P1 - 2026-12-08";

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolvePromise, reject) => {
    const req = request(url, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => resolvePromise({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

async function gone(pid: number, ms = 10_000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return !alive(pid);
}

function canListen(port: number): Promise<boolean> {
  return new Promise((resolvePromise) => {
    const server = createServer();
    server.once("error", () => resolvePromise(false));
    server.listen(port, "127.0.0.1", () => server.close(() => resolvePromise(true)));
  });
}

/**
 * A range of 21 free ports in a band of its own (20000 to 23999), so the preview
 * tests of other files, which run at the same time, never pick a port of the adapter tests. A port the
 * OS hands out is not used: Windows hands them out in sequence, so ranges built from them
 * overlap.
 */
async function freeRange(): Promise<[number, number]> {
  for (let i = 0; i < 50; i++) {
    const from = 20000 + 25 * Math.floor(Math.random() * 159);
    let free = true;
    for (let port = from; free && port <= from + 20; port++) free = await canListen(port);
    if (free) return [from, from + 20];
  }
  throw new Error("no free port range in 20000-23999");
}

function occupy(port: number): Promise<Server> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolvePromise(server));
  });
}

const read = (path: string) => readFileSync(path, "utf8").replace(/\r\n/g, "\n");

describe("LocalPreviewHost (H1 to H4)", () => {
  let base: string;
  let repo: string;
  let project: Project;
  let gitHost: LocalGitProjectHost;
  let host: LocalPreviewHost;
  let range: [number, number];
  let firstSha: string;
  let baseSha: string;
  let taskWs: Workspace;
  const handles: PreviewHandle[] = [];
  const servers: Server[] = [];

  beforeEach(async () => {
    base = tempBase("apptoria-preview-");
    repo = previewRepo(base);
    project = {
      tenantId: "local",
      projectId: "demo",
      location: repo,
      createdAt: "2026-12-08T00:00:00.000Z",
    };
    gitHost = new LocalGitProjectHost({ worktreesDir: join(base, "home", "worktrees") });
    host = new LocalPreviewHost({
      projectHost: gitHost,
      tempDir: join(base, "home", "tmp"),
      pollMs: 100,
    });
    range = await freeRange();
    taskWs = await gitHost.ensureWorkspace(project, {
      taskId: "T-0001",
      branch: "factory/T-0001-a",
    });
    baseSha = taskWs.baseSha;
    writeIn(taskWs.path, "content.txt", "one\n");
    sh(taskWs.path, "add", "-A");
    sh(taskWs.path, "commit", "-m", "feat: one");
    firstSha = sh(taskWs.path, "rev-parse", "HEAD");
    writeIn(taskWs.path, "content.txt", "two\n");
    sh(taskWs.path, "add", "-A");
    sh(taskWs.path, "commit", "-m", "feat: two");
  });

  afterEach(async () => {
    for (const h of handles.splice(0)) await host.stop(h);
    for (const s of servers.splice(0)) await new Promise((r) => s.close(() => r(undefined)));
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  });

  async function prepared(previewId = "P1"): Promise<Workspace> {
    const result = await host.prepare({
      project,
      taskId: "T-0001",
      previewId,
      commitSha: firstSha,
      baseSha,
    });
    if (!result.ok) throw new Error(result.detail);
    return result.workspace;
  }

  function startInput(ws: Workspace, over: Partial<PreviewStartInput> = {}): PreviewStartInput {
    return {
      workspace: ws,
      commands: { seed: "node seed.js", start: "node server.js" },
      prepared: false,
      env: {
        APP_PREVIEW: "1",
        APP_PREVIEW_LABEL: LABEL,
        APP_PREVIEW_TASK: "T-0001",
        APP_PREVIEW_ID: "P1",
        APP_PREVIEW_DATE: "2026-12-08",
      },
      publicEnvPrefixes: [],
      portRange: range,
      takenPorts: [],
      readyTimeoutMs: 15_000,
      installTimeoutMs: 30_000,
      seedTimeoutMs: 30_000,
      requireLoopback: false,
      logFile: join(base, "logs", "server.log"),
      ...over,
    };
  }

  async function started(input: PreviewStartInput): Promise<PreviewHandle> {
    const result = await host.start(input);
    if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
    handles.push(result.handle);
    return result.handle;
  }

  async function stop(handle: PreviewHandle): Promise<void> {
    handles.splice(handles.indexOf(handle), 1);
    await host.stop(handle);
  }

  it("H1: serves the pinned commit with the label, seeds once, stops, and removes", async () => {
    const ws = await prepared();
    const handle = await started(startInput(ws));
    expect(handle.url).toBe(`http://localhost:${handle.port}`);
    expect(handle.port).toBeGreaterThanOrEqual(range[0]);
    const page = await get(`http://127.0.0.1:${handle.port}/`);
    expect(page.status).toBe(200);
    expect(page.body.replace(/\r\n/g, "\n")).toBe(`${LABEL}\none\n`);
    expect(read(join(taskWs.path, "content.txt"))).toBe("two\n");
    expect(read(join(ws.path, "seed-count.txt"))).toBe("seeded\n");
    expect(existsSync(join(ws.path, "data.json"))).toBe(true);
    expect(read(join(base, "logs", "server.log"))).toContain("node seed.js");

    await stop(handle);
    expect(await isPortFree(handle.port)).toBe(true);

    const again = await started(startInput(ws, { prepared: true, preferredPort: handle.port }));
    expect(again.port).toBe(handle.port);
    expect(read(join(ws.path, "seed-count.txt"))).toBe("seeded\n");
    await stop(again);

    expect(await host.remove({ project, taskId: "T-0001", previewId: "P1" })).toBe(true);
    expect(existsSync(ws.path)).toBe(false);
  });

  it("H1: maps an unknown commit to commit_missing", async () => {
    const result = await host.prepare({
      project,
      taskId: "T-0001",
      previewId: "P9",
      commitSha: "f".repeat(40),
      baseSha,
    });
    expect(result).toMatchObject({ ok: false, reason: "commit_missing" });
  });

  it("H2: stop ends a shell chain completely and frees the port", async () => {
    const ws = await prepared();
    const handle = await started(startInput(ws, { commands: { start: "node chain.js" } }));
    expect((await get(`http://127.0.0.1:${handle.port}/`)).status).toBe(200);
    const serverPid = Number(read(join(ws.path, "server.pid")));
    expect(serverPid).not.toBe(handle.pid);
    await stop(handle);
    expect(await gone(serverPid)).toBe(true);
    expect(await isPortFree(handle.port)).toBe(true);
    await expect(get(`http://127.0.0.1:${handle.port}/`)).rejects.toThrow();
  });

  describe("H3: failures", () => {
    it("has no start command for a product without one", () => {
      const commands = resolvePreviewCommands({
        packageJson: { scripts: { test: "node --test" } },
        packageManager: "npm",
        hasLockfile: false,
        hasPreviewMd: false,
      });
      expect(commands.start).toBeUndefined();
    });

    it("start_failed when the command exits", async () => {
      const ws = await prepared();
      const result = await host.start(
        startInput(ws, { commands: { start: "node server.js exit" } }),
      );
      expect(result).toMatchObject({ ok: false, reason: "start_failed", prepared: true });
      if (!result.ok) expect(result.detail).toContain("failing on purpose");
    });

    it("not_ready when the server never answers", async () => {
      const ws = await prepared();
      const result = await host.start(
        startInput(ws, { commands: { start: "node server.js never" }, readyTimeoutMs: 1500 }),
      );
      expect(result).toMatchObject({ ok: false, reason: "not_ready" });
    });

    it("port_busy, then success on the next port", async () => {
      const ws = await prepared();
      const [busy] = range;
      servers.push(await occupy(busy));
      let lied = false;
      const racy = new LocalPreviewHost({
        projectHost: gitHost,
        tempDir: join(base, "home", "tmp"),
        pollMs: 100,
        // The port looks free when it is chosen and is taken when the app binds.
        isPortFree: async (port) => {
          if (port === busy && !lied) {
            lied = true;
            return true;
          }
          return isPortFree(port);
        },
      });
      const result = await racy.start(startInput(ws, { preferredPort: busy }));
      if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
      expect(lied).toBe(true);
      expect(result.handle.port).not.toBe(busy);
      expect((await get(`http://127.0.0.1:${result.handle.port}/`)).status).toBe(200);
      await racy.stop(result.handle);
    });

    it("no_free_port when the range is taken", async () => {
      const ws = await prepared();
      const [port] = range;
      servers.push(await occupy(port));
      const result = await host.start(startInput(ws, { portRange: [port, port] }));
      expect(result).toMatchObject({ ok: false, reason: "no_free_port", prepared: false });
      const taken = await host.start(
        startInput(ws, { portRange: [port + 1, port + 1], takenPorts: [port + 1] }),
      );
      expect(taken).toMatchObject({ ok: false, reason: "no_free_port" });
    });

    it("seed_failed and install_failed", async () => {
      const ws = await prepared();
      const seed = await host.start(
        startInput(ws, { commands: { seed: "node seed.js fail", start: "node server.js" } }),
      );
      expect(seed).toMatchObject({ ok: false, reason: "seed_failed", prepared: false });
      if (!seed.ok) expect(seed.detail).toContain("exited with code 2");
      const install = await host.start(
        startInput(ws, { commands: { install: "node seed.js fail", start: "node server.js" } }),
      );
      expect(install).toMatchObject({ ok: false, reason: "install_failed", prepared: false });
    });

    const addresses = externalIpv4();
    if (addresses.length === 0) {
      console.warn("H3 not_loopback skipped: this machine has no non-internal IPv4 address");
    }
    it.skipIf(addresses.length === 0)(
      "not_loopback for a server bound to every interface; passed when bound to loopback",
      async () => {
        const ws = await prepared();
        const all = await host.start(
          startInput(ws, { commands: { start: "node server.js all" }, requireLoopback: true }),
        );
        expect(all).toMatchObject({ ok: false, reason: "not_loopback" });
        if (!all.ok) expect(all.detail).toMatch(/start it bound to 127\.0\.0\.1/);
        const pid = Number(read(join(ws.path, "server.pid")));
        expect(await gone(pid)).toBe(true);

        const loop = await host.start(startInput(ws, { prepared: true, requireLoopback: true }));
        if (!loop.ok) throw new Error(`${loop.reason}: ${loop.detail}`);
        handles.push(loop.handle);
        expect(loop.loopback).toBe("passed");
      },
    );

    it("skips the loopback check on a machine without another address", async () => {
      const ws = await prepared();
      const lone = new LocalPreviewHost({
        projectHost: gitHost,
        tempDir: join(base, "home", "tmp"),
        pollMs: 100,
        answersOnOtherAddress: async () => ({ checked: [] }),
      });
      const result = await lone.start(startInput(ws, { requireLoopback: true }));
      if (!result.ok) throw new Error(`${result.reason}: ${result.detail}`);
      expect(result.loopback).toBe("skipped");
      await lone.stop(result.handle);
    });
  });

  it("H4: the app gets the preview variables and none of the factory's secrets", async () => {
    const saved = {
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      APPTORIA_HOME: process.env.APPTORIA_HOME,
    };
    process.env.ANTHROPIC_API_KEY = "sk-ant-test-0000000000000000";
    process.env.GITHUB_TOKEN = "ghp_test0000000000000000000000";
    process.env.APPTORIA_HOME = join(base, "home");
    try {
      const ws = await prepared();
      const handle = await started(startInput(ws, { publicEnvPrefixes: ["NEXT_PUBLIC_"] }));
      const env = JSON.parse(readFileSync(join(ws.path, "env.json"), "utf8")) as Record<
        string,
        string
      >;
      expect(env).toMatchObject({
        APP_PREVIEW: "1",
        APP_PREVIEW_LABEL: LABEL,
        APP_PREVIEW_TASK: "T-0001",
        APP_PREVIEW_ID: "P1",
        APP_PREVIEW_DATE: "2026-12-08",
        APP_PREVIEW_URL: `http://localhost:${handle.port}`,
        NEXT_PUBLIC_APP_PREVIEW: "1",
        NEXT_PUBLIC_APP_PREVIEW_URL: `http://localhost:${handle.port}`,
        PORT: String(handle.port),
        HOST: "127.0.0.1",
        HOSTNAME: "127.0.0.1",
        BROWSER: "none",
      });
      const keys = Object.keys(env).map((k) => k.toUpperCase());
      expect(keys).not.toContain("ANTHROPIC_API_KEY");
      expect(keys).not.toContain("GITHUB_TOKEN");
      expect(keys.some((k) => k.startsWith("APPTORIA_"))).toBe(false);
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it("H5: startDevServer writes the log file and reports the pid and the exit", async () => {
    const ws = await prepared();
    let port = range[1];
    while (!(await isPortFree(port))) port -= 1;
    const logFile = join(base, "logs", "dev.log");
    const result = await startDevServer({
      cwd: ws.path,
      command: "node server.js",
      baseUrl: `http://localhost:${port}`,
      probeUrl: `http://127.0.0.1:${port}/`,
      readyTimeoutMs: 15_000,
      tempDir: join(base, "home", "tmp"),
      env: { APP_PREVIEW_LABEL: "L" },
      logFile,
      pollMs: 100,
    });
    if (!result.ok) throw new Error(result.reason);
    expect(result.server.pid).toBeGreaterThan(0);
    expect((await get(`http://127.0.0.1:${port}/`)).body.startsWith("L\n")).toBe(true);
    await result.server.stop();
    await expect(result.server.exited).resolves.toHaveProperty("code");
    expect(read(logFile)).toContain("listening on 127.0.0.1");
  });
});

describe("UrlOpener (H6)", () => {
  const url = "http://localhost:4301/login";

  it("builds the command of each platform", () => {
    expect(browserCommand(url, "win32")).toEqual({ file: "cmd", args: ["/c", "start", "", url] });
    expect(browserCommand(url, "darwin")).toEqual({ file: "open", args: [url] });
    expect(browserCommand(url, "linux")).toEqual({ file: "xdg-open", args: [url] });
  });

  it("spawns the command and refuses a URL that does not match the pattern", async () => {
    const calls: { file: string; args: string[] }[] = [];
    const opener = new LocalUrlOpener({
      platform: "win32",
      spawn: async (file, args) => {
        calls.push({ file, args });
        return { ok: true };
      },
    });
    expect(await opener.open(url)).toEqual({ ok: true });
    expect(calls).toEqual([{ file: "cmd", args: ["/c", "start", "", url] }]);
    for (const bad of [
      "http://example.com:4301",
      "https://localhost:4301",
      "http://localhost:4301/?a=1&calc",
      "file:///etc/passwd",
    ]) {
      expect((await opener.open(bad)).ok, bad).toBe(false);
    }
    expect(calls).toHaveLength(1);
    expect(opener.command()).toBe("cmd");
  });

  it("reports a browser command that cannot start", async () => {
    const opener = new LocalUrlOpener({
      platform: "linux",
      spawn: async (file) => ({ ok: false, detail: `${file} could not start: ENOENT` }),
    });
    expect(await opener.open(url)).toEqual({
      ok: false,
      detail: "xdg-open could not start: ENOENT",
    });
  });
});
