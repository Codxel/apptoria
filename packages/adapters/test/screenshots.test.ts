import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer, request } from "node:http";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NoScreenshotCapturer } from "../src/screenshots/none.js";
import {
  type BrowserCandidate,
  browserInstallHint,
  type DriverRoute,
  findBrowsers,
  freeCapturePort,
  isLoopbackUrl,
  loadPlaywrightCore,
  PlaywrightScreenshotCapturer,
  type ScreenshotDriver,
  withPort,
} from "../src/screenshots/playwright-capturer.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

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

function freePort(): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolvePromise(port));
    });
  });
}

function httpStatus(url: string): Promise<number> {
  return new Promise((resolvePromise, reject) => {
    const req = request(url, (res) => {
      res.resume();
      resolvePromise(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

type Recorded = {
  launches: Record<string, unknown>[];
  contexts: Record<string, unknown>[];
  routed: { url: string; action: "abort" | "continue" }[];
  visited: { url: string; status: number }[];
};

/** A fake `playwright-core`: fetches each page for real, returns a tiny PNG. */
function fakeDriver(
  rec: Recorded,
  opts: {
    failLaunch?: (o: Record<string, unknown>) => boolean;
    failPath?: string;
    /** The status the main response reports; the real fetch still runs. */
    statusFor?: (url: string) => number | undefined;
  } = {},
): ScreenshotDriver {
  return {
    chromium: {
      async launch(options) {
        rec.launches.push(options);
        if (opts.failLaunch?.(options)) throw new Error("Executable doesn't exist\nmore lines");
        return {
          async newContext(contextOptions) {
            rec.contexts.push(contextOptions);
            let handler: (route: DriverRoute) => Promise<void> | void = () => {};
            const routeOnce = async (url: string) => {
              let action: "abort" | "continue" = "continue";
              await handler({
                request: () => ({ url: () => url }),
                abort: async () => {
                  action = "abort";
                },
                continue: async () => {
                  action = "continue";
                },
              });
              rec.routed.push({ url, action });
            };
            return {
              async route(_pattern, h) {
                handler = h;
              },
              async newPage() {
                return {
                  async goto(url) {
                    await routeOnce(url);
                    await routeOnce("https://cdn.example.com/lib.js");
                    if (opts.failPath && url.endsWith(opts.failPath)) {
                      throw new Error("net::ERR_ABORTED");
                    }
                    rec.visited.push({ url, status: await httpStatus(url) });
                    const status = opts.statusFor?.(url);
                    return status === undefined ? null : { status: () => status };
                  },
                  async waitForTimeout() {},
                  async evaluate() {
                    return 9000;
                  },
                  async screenshot(o) {
                    expect(o.clip.height).toBe(4000);
                    return PNG;
                  },
                };
              },
              async close() {},
            };
          },
          async close() {},
        };
      },
    },
  };
}

const CHROME: BrowserCandidate = {
  label: "Google Chrome (channel chrome)",
  path: "/fake/chrome",
  launch: { channel: "chrome" },
};

describe("PlaywrightScreenshotCapturer", () => {
  let dir: string;
  let tempDir: string;
  let browsersDir: string;
  let rec: Recorded;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "apptoria-shots-"));
    tempDir = join(dir, "home", "tmp");
    browsersDir = join(dir, "home", "browsers");
    rec = { launches: [], contexts: [], routed: [], visited: [] };
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const capturer = (
    extra: Partial<ConstructorParameters<typeof PlaywrightScreenshotCapturer>[0]>,
  ) =>
    new PlaywrightScreenshotCapturer({
      browsersDir,
      tempDir,
      loadDriver: async () => fakeDriver(rec),
      locateBrowsers: () => [CHROME],
      pollMs: 100,
      ...extra,
    });

  const script = (name: string, code: string) => {
    writeFileSync(join(dir, name), code);
    return `node ${name}`;
  };

  const input = (start: string, baseUrl: string, readyTimeoutMs = 15_000) => ({
    cwd: dir,
    start,
    baseUrl,
    pages: [
      { name: "home", path: "/" },
      { name: "about", path: "/about" },
    ],
    readyTimeoutMs,
  });

  it("skips with no_driver when playwright-core cannot be loaded", async () => {
    const c = capturer({
      loadDriver: async () => {
        throw new Error("Cannot find package 'playwright-core'");
      },
    });
    const result = await c.capture(input('node -e "process.exit(1)"', "http://localhost:1"));
    expect(result).toMatchObject({ status: "skipped", code: "no_driver" });
    if (result.status === "skipped") expect(result.reason).toContain("playwright-core");
  });

  it("skips with no_browser and the install command when no browser is present", async () => {
    const c = capturer({ locateBrowsers: () => [] });
    const result = await c.capture(input('node -e "process.exit(1)"', "http://localhost:1"));
    expect(result).toMatchObject({ status: "skipped", code: "no_browser" });
    if (result.status === "skipped") {
      expect(result.reason).toContain(browserInstallHint(browsersDir));
      expect(result.reason).toContain("PLAYWRIGHT_BROWSERS_PATH");
    }
    expect(rec.launches).toHaveLength(0);
  });

  it("skips with no_browser when every candidate fails to launch, trying each in order", async () => {
    const local: BrowserCandidate = {
      label: "Chromium 1255",
      path: "/x/chrome",
      launch: { executablePath: "/x/chrome" },
    };
    const c = capturer({
      loadDriver: async () => fakeDriver(rec, { failLaunch: () => true }),
      locateBrowsers: () => [CHROME, local],
    });
    const result = await c.capture(input('node -e "process.exit(1)"', "http://localhost:1"));
    expect(result).toMatchObject({ status: "skipped", code: "no_browser" });
    expect(rec.launches.map((l) => l.channel ?? l.executablePath)).toEqual(["chrome", "/x/chrome"]);
    if (result.status === "skipped") expect(result.reason).toContain("Executable doesn't exist");
  });

  it("skips with start_failed when the UI command exits before the URL answers", async () => {
    const port = await freePort();
    const result = await capturer({}).capture(
      input('node -e "process.exit(1)"', `http://127.0.0.1:${port}`),
    );
    expect(result).toMatchObject({ status: "skipped", code: "start_failed" });
    if (result.status === "skipped") expect(result.reason).toContain("exited with code 1");
  });

  it("skips with not_ready after the timeout and stops the server tree", async () => {
    const port = await freePort();
    const start = script(
      "hang.cjs",
      "require('node:fs').writeFileSync('hang.pid', String(process.pid)); console.log('warming up'); setInterval(() => {}, 1000);",
    );
    const result = await capturer({}).capture(input(start, `http://127.0.0.1:${port}`, 1500));
    expect(result).toMatchObject({ status: "skipped", code: "not_ready" });
    if (result.status === "skipped") expect(result.reason).toContain("warming up");
    const pid = Number(readFileSync(join(dir, "hang.pid"), "utf8"));
    expect(await gone(pid)).toBe(true);
  });

  it("captures every page at both viewports from a real local server, then stops it", async () => {
    const port = await freePort();
    const start = script(
      "server.cjs",
      [
        "const fs = require('node:fs');",
        "fs.writeFileSync('server.pid', String(process.pid));",
        "fs.writeFileSync('server.env', JSON.stringify({ port: process.env.PORT, ci: process.env.CI, browser: process.env.BROWSER, tmp: process.env.TMPDIR, temp: process.env.TEMP, anthropic: Object.keys(process.env).filter((k) => k.toUpperCase().startsWith('ANTHROPIC_')) }));",
        "require('node:http').createServer((req, res) => { res.end('<h1>' + req.url + '</h1>'); }).listen(Number(process.env.PORT), '127.0.0.1');",
      ].join("\n"),
    );
    process.env.ANTHROPIC_API_KEY_TEST_ONLY = "sk-should-not-leak";
    let result: Awaited<ReturnType<PlaywrightScreenshotCapturer["capture"]>>;
    try {
      result = await capturer({
        baseEnv: { ...process.env, ANTHROPIC_API_KEY: "sk-nope" },
      }).capture(input(start, `http://127.0.0.1:${port}`));
    } finally {
      delete process.env.ANTHROPIC_API_KEY_TEST_ONLY;
    }

    expect(result.status).toBe("captured");
    if (result.status !== "captured") return;
    expect(result.problems).toEqual([]);
    expect(result.shots.map((s) => `${s.page}-${s.viewport}`)).toEqual([
      "home-desktop",
      "about-desktop",
      "home-mobile",
      "about-mobile",
    ]);
    // Milestone 8 design item 7: the server runs on a free port, not the product's own.
    const used = Number(new URL(result.baseUrl ?? "").port);
    expect(used).not.toBe(port);
    expect(used < 4300 || used > 4399).toBe(true);
    expect(result.notes).toEqual([]);
    expect(result.shots[1]?.url).toBe(`http://127.0.0.1:${used}/about`);
    expect(result.shots[0]?.png).toEqual(PNG);
    expect(rec.visited.every((v) => v.status === 200)).toBe(true);
    expect(rec.contexts.map((c) => c.viewport)).toEqual([
      { width: 1280, height: 800 },
      { width: 390, height: 844 },
    ]);

    // Only loopback requests leave the browser.
    expect(
      rec.routed.filter((r) => r.url.includes("example.com")).every((r) => r.action === "abort"),
    ).toBe(true);
    expect(
      rec.routed.filter((r) => r.url.includes("127.0.0.1")).every((r) => r.action === "continue"),
    ).toBe(true);

    // The browser's temp variables point at the factory temp folder; no key reaches it.
    const launch = rec.launches[0] as {
      env: Record<string, string>;
      channel: string;
      headless: boolean;
    };
    expect(launch.channel).toBe("chrome");
    expect(launch.headless).toBe(true);
    expect(launch.env.TMPDIR).toBe(tempDir);
    expect(launch.env.TEMP).toBe(tempDir);
    expect(launch.env.TMP).toBe(tempDir);
    expect(Object.keys(launch.env).some((k) => k.toUpperCase().startsWith("ANTHROPIC_"))).toBe(
      false,
    );

    // The server got PORT, CI, BROWSER, the temp folder, and no ANTHROPIC variable.
    const serverEnv = JSON.parse(readFileSync(join(dir, "server.env"), "utf8"));
    expect(serverEnv).toEqual({
      port: String(used),
      ci: "1",
      browser: "none",
      tmp: tempDir,
      temp: tempDir,
      anthropic: [],
    });

    const pid = Number(readFileSync(join(dir, "server.pid"), "utf8"));
    expect(await gone(pid)).toBe(true);
  });

  it("records a failing page in problems and keeps the others", async () => {
    const port = await freePort();
    const start = script(
      "server.cjs",
      "require('node:http').createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');",
    );
    const c = capturer({ loadDriver: async () => fakeDriver(rec, { failPath: "/about" }) });
    const result = await c.capture(input(start, `http://127.0.0.1:${port}`));
    expect(result.status).toBe("captured");
    if (result.status !== "captured") return;
    expect(result.shots.map((s) => s.page)).toEqual(["home", "home"]);
    expect(result.problems).toHaveLength(2);
    expect(result.problems[0]).toContain("about (desktop)");
    expect(result.problems[0]).toContain("net::ERR_ABORTED");
  });

  it("records a page that answers with an error status as not captured and keeps the others", async () => {
    const start = script(
      "server.cjs",
      "require('node:http').createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');",
    );
    const c = capturer({
      loadDriver: async () =>
        fakeDriver(rec, { statusFor: (url) => (url.endsWith("/about") ? 404 : 200) }),
    });
    const result = await c.capture(input(start, `http://127.0.0.1:${await freePort()}`));
    expect(result.status).toBe("captured");
    if (result.status !== "captured") return;
    expect(result.shots.map((s) => `${s.page}-${s.viewport}`)).toEqual([
      "home-desktop",
      "home-mobile",
    ]);
    expect(result.missed?.map((m) => `${m.page} ${m.viewport} ${m.reason}`)).toEqual([
      "about desktop HTTP 404",
      "about mobile HTTP 404",
    ]);
  });

  it("opens each page only at the viewports it asks for", async () => {
    const start = script(
      "server.cjs",
      "require('node:http').createServer((req, res) => res.end('ok')).listen(Number(process.env.PORT), '127.0.0.1');",
    );
    const result = await capturer({}).capture({
      ...input(start, `http://127.0.0.1:${await freePort()}`),
      pages: [
        { name: "orders-42", path: "/orders/42", viewports: ["mobile"] },
        { name: "home", path: "/", viewports: ["desktop", "mobile"] },
      ],
    });
    expect(result.status).toBe("captured");
    if (result.status !== "captured") return;
    expect(result.shots.map((s) => `${s.page}-${s.viewport}`)).toEqual([
      "home-desktop",
      "orders-42-mobile",
      "home-mobile",
    ]);
    expect(rec.contexts).toHaveLength(2);
  });

  it("uses the product's own URL when the start command ignores PORT, and says so", async () => {
    const own = await freePort();
    const start = script(
      "server.cjs",
      `require('node:http').createServer((req, res) => res.end('ok')).listen(${own}, '127.0.0.1');`,
    );
    const free = await freePort();
    const result = await capturer({ pickPort: async () => free }).capture(
      input(start, `http://127.0.0.1:${own}`),
    );
    expect(result.status).toBe("captured");
    if (result.status !== "captured") return;
    expect(result.baseUrl).toBe(`http://127.0.0.1:${own}`);
    expect(result.notes).toEqual([
      `the start command ignored PORT=${free}; used http://127.0.0.1:${own}`,
    ]);
    expect(result.shots[0]?.url).toBe(`http://127.0.0.1:${own}/`);
  });

  it("never captures a server that already answered at the product's URL before the start", async () => {
    const own = await freePort();
    const other = createHttpServer((_req, res) => res.end("someone else"));
    await new Promise<void>((r) => other.listen(own, "127.0.0.1", () => r()));
    try {
      const result = await capturer({ pickPort: async () => freePort() }).capture(
        input('node -e "setTimeout(() => {}, 60000)"', `http://127.0.0.1:${own}`, 1500),
      );
      expect(result).toMatchObject({ status: "skipped", code: "not_ready" });
    } finally {
      await new Promise<void>((r) => other.close(() => r()));
    }
  });
});

describe("freeCapturePort", () => {
  it("draws again while the OS gives a preview port", async () => {
    const draws = [4300, 4399, 4350, 5123];
    const port = await freeCapturePort([4300, 4399], async () => draws.shift() ?? 0);
    expect(port).toBe(5123);
  });

  it("gives up after ten draws inside the preview range", async () => {
    expect(await freeCapturePort([4300, 4399], async () => 4310)).toBeUndefined();
  });

  it("rewrites the base URL with the port", () => {
    expect(withPort("http://localhost:3000", 5001)).toBe("http://localhost:5001");
    expect(withPort("http://127.0.0.1", 5001)).toBe("http://127.0.0.1:5001");
  });
});

describe("findBrowsers", () => {
  const files = (paths: string[]) => (path: string) => paths.includes(path);

  it("prefers Chrome, then Edge, then a Chromium in the browsers folder", () => {
    const browsersDir = "/f/.apptoria/browsers";
    const local = join(
      browsersDir,
      "chromium_headless_shell-1255",
      "chrome-headless-shell-linux64",
      "chrome-headless-shell",
    );
    const found = findBrowsers({
      browsersDir,
      platform: "linux",
      arch: "x64",
      env: {},
      exists: files(["/opt/google/chrome/chrome", "/opt/microsoft/msedge/msedge", local]),
      readDir: () => ["chromium_headless_shell-1200", "chromium_headless_shell-1255", ".links"],
    });
    expect(found.map((c) => c.launch)).toEqual([
      { channel: "chrome" },
      { channel: "msedge" },
      { executablePath: local },
    ]);
    expect(found[0]?.label).toBe("Google Chrome (channel chrome)");
    expect(found[2]?.label).toContain("Chromium 1255");
  });

  it("finds Edge under Program Files on Windows when Chrome is absent", () => {
    const edge = "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe";
    const found = findBrowsers({
      browsersDir: "F:\\apptoria\\.apptoria\\browsers",
      platform: "win32",
      arch: "x64",
      env: {
        LOCALAPPDATA: "C:\\Users\\op\\AppData\\Local",
        PROGRAMFILES: "C:\\Program Files",
        "PROGRAMFILES(X86)": "C:\\Program Files (x86)",
      },
      exists: files([edge]),
      readDir: () => [],
    });
    expect(found).toEqual([
      { label: "Microsoft Edge (channel msedge)", path: edge, launch: { channel: "msedge" } },
    ]);
  });

  it("uses only the configured channel ahead of the browsers folder", () => {
    const found = findBrowsers({
      browsersDir: "/b",
      channel: "msedge",
      platform: "linux",
      arch: "x64",
      env: {},
      exists: files(["/opt/google/chrome/chrome", "/opt/microsoft/msedge/msedge"]),
      readDir: () => [],
    });
    expect(found.map((c) => c.launch)).toEqual([{ channel: "msedge" }]);
    const unknown = findBrowsers({
      browsersDir: "/b",
      channel: "chromium",
      platform: "linux",
      arch: "x64",
      env: {},
      exists: () => false,
      readDir: () => [],
    });
    expect(unknown).toEqual([
      { label: "channel chromium (configured)", launch: { channel: "chromium" } },
    ]);
  });

  it("finds nothing on a machine with no browser", () => {
    expect(
      findBrowsers({
        browsersDir: "/b",
        platform: "linux",
        arch: "x64",
        env: {},
        exists: () => false,
        readDir: () => ["chromium-1255"],
      }),
    ).toEqual([]);
  });
});

describe("helpers", () => {
  it("allows only loopback requests", () => {
    expect(isLoopbackUrl("http://localhost:3000/a")).toBe(true);
    expect(isLoopbackUrl("http://127.0.0.1:5173/")).toBe(true);
    expect(isLoopbackUrl("http://[::1]:8080/")).toBe(true);
    expect(isLoopbackUrl("data:image/png;base64,AAAA")).toBe(true);
    expect(isLoopbackUrl("https://fonts.googleapis.com/css")).toBe(false);
    expect(isLoopbackUrl("http://localhost.evil.com/")).toBe(false);
    expect(isLoopbackUrl("not a url")).toBe(false);
  });

  it("prints the install command for the platform", () => {
    expect(browserInstallHint("F:\\a\\.apptoria\\browsers", "win32")).toBe(
      '$env:PLAYWRIGHT_BROWSERS_PATH = "F:\\a\\.apptoria\\browsers"; corepack pnpm --filter @apptoria/adapters exec playwright-core install chromium',
    );
    expect(browserInstallHint("/a/.apptoria/browsers", "linux")).toContain(
      'PLAYWRIGHT_BROWSERS_PATH="/a/.apptoria/browsers" corepack pnpm',
    );
  });

  it("restores PLAYWRIGHT_BROWSERS_PATH after loading the driver, present or not", async () => {
    const before = process.env.PLAYWRIGHT_BROWSERS_PATH;
    await loadPlaywrightCore("/nowhere/browsers").catch(() => undefined);
    expect(process.env.PLAYWRIGHT_BROWSERS_PATH).toBe(before);
  });

  it("NoScreenshotCapturer always skips as not configured", async () => {
    const result = await new NoScreenshotCapturer().capture();
    expect(result).toMatchObject({ status: "skipped", code: "not_configured" });
  });
});
