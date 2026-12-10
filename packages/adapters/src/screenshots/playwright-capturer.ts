import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { PREVIEW_DEFAULTS, type ScreenshotCapture, type ScreenshotCapturer } from "@apptoria/core";
import { answers, type DevServerStart, startDevServer } from "./dev-server.js";

/**
 * The few parts of `playwright-core` the capturer uses. Declared here so this package builds and
 * runs without the optional dependency, and so tests inject a fake driver.
 */
export type ScreenshotDriver = {
  chromium: {
    launch(options: {
      headless: boolean;
      channel?: string;
      executablePath?: string;
      env?: Record<string, string>;
      timeout?: number;
    }): Promise<DriverBrowser>;
  };
};
export type DriverBrowser = {
  newContext(options: {
    viewport: { width: number; height: number };
    isMobile?: boolean;
    hasTouch?: boolean;
    deviceScaleFactor?: number;
  }): Promise<DriverContext>;
  close(): Promise<void>;
};
export type DriverRoute = {
  request(): { url(): string };
  abort(): Promise<void>;
  continue(): Promise<void>;
};
export type DriverContext = {
  route(url: string, handler: (route: DriverRoute) => Promise<void> | void): Promise<void>;
  newPage(): Promise<DriverPage>;
  close(): Promise<void>;
};
export type DriverPage = {
  /** Playwright resolves with the main response (`status()`), or null for some navigations. */
  goto(url: string, options: { waitUntil: "load"; timeout: number }): Promise<unknown>;
  waitForTimeout(ms: number): Promise<void>;
  evaluate(expression: string): Promise<unknown>;
  screenshot(options: {
    fullPage: boolean;
    clip: { x: number; y: number; width: number; height: number };
  }): Promise<Uint8Array>;
};

/** One browser the capturer may launch, in the order it tries them. */
export type BrowserCandidate = {
  /** Shown by `apptoria doctor` and in skip reasons. */
  label: string;
  /** Executable on disk, when known. */
  path?: string;
  launch: { channel: string } | { executablePath: string };
};

export const VIEWPORTS = {
  desktop: { width: 1280, height: 800 },
  mobile: { width: 390, height: 844 },
} as const;

/** Screenshots are clipped to this height. */
export const MAX_SHOT_HEIGHT = 4000;
/** Settle time after the `load` event. */
export const SETTLE_MS = 500;
const NAVIGATION_TIMEOUT_MS = 30_000;
const LAUNCH_TIMEOUT_MS = 30_000;

/** Where Playwright's own channels live, per platform (mirrors playwright-core 1.65). */
const CHANNEL_PATHS: Record<string, Partial<Record<NodeJS.Platform, string>>> = {
  chrome: {
    linux: "/opt/google/chrome/chrome",
    darwin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    win32: "Google\\Chrome\\Application\\chrome.exe",
  },
  "chrome-beta": {
    linux: "/opt/google/chrome-beta/chrome",
    darwin: "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
    win32: "Google\\Chrome Beta\\Application\\chrome.exe",
  },
  "chrome-dev": {
    linux: "/opt/google/chrome-unstable/chrome",
    darwin: "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
    win32: "Google\\Chrome Dev\\Application\\chrome.exe",
  },
  "chrome-canary": {
    linux: "/opt/google/chrome-canary/chrome",
    darwin: "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
    win32: "Google\\Chrome SxS\\Application\\chrome.exe",
  },
  msedge: {
    linux: "/opt/microsoft/msedge/msedge",
    darwin: "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    win32: "Microsoft\\Edge\\Application\\msedge.exe",
  },
  "msedge-beta": {
    linux: "/opt/microsoft/msedge-beta/msedge",
    darwin: "/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta",
    win32: "Microsoft\\Edge Beta\\Application\\msedge.exe",
  },
  "msedge-dev": {
    linux: "/opt/microsoft/msedge-dev/msedge",
    darwin: "/Applications/Microsoft Edge Dev.app/Contents/MacOS/Microsoft Edge Dev",
    win32: "Microsoft\\Edge Dev\\Application\\msedge.exe",
  },
};

const CHANNEL_NAMES: Record<string, string> = {
  chrome: "Google Chrome",
  msedge: "Microsoft Edge",
};

/** Executable of a Chromium that `playwright-core install chromium` puts in a browsers folder. */
const LOCAL_CHROMIUM: { prefix: string; exe: Record<string, string[]> }[] = [
  {
    prefix: "chromium_headless_shell-",
    exe: {
      "linux-x64": ["chrome-headless-shell-linux64", "chrome-headless-shell"],
      "linux-arm64": ["chrome-headless-shell-linux-arm64", "chrome-headless-shell"],
      "darwin-x64": ["chrome-headless-shell-mac-x64", "chrome-headless-shell"],
      "darwin-arm64": ["chrome-headless-shell-mac-arm64", "chrome-headless-shell"],
      "win32-x64": ["chrome-headless-shell-win64", "chrome-headless-shell.exe"],
    },
  },
  {
    prefix: "chromium-",
    exe: {
      "linux-x64": ["chrome-linux64", "chrome"],
      "linux-arm64": ["chrome-linux-arm64", "chrome"],
      "darwin-x64": [
        "chrome-mac-x64",
        "Google Chrome for Testing.app",
        "Contents",
        "MacOS",
        "Google Chrome for Testing",
      ],
      "darwin-arm64": [
        "chrome-mac-arm64",
        "Google Chrome for Testing.app",
        "Contents",
        "MacOS",
        "Google Chrome for Testing",
      ],
      "win32-x64": ["chrome-win64", "chrome.exe"],
    },
  },
];

export type BrowserLookup = {
  browsersDir: string;
  channel?: string;
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Record<string, string | undefined>;
  exists?: (path: string) => boolean;
  readDir?: (path: string) => string[];
};

function channelPath(channel: string, lookup: Required<BrowserLookup>): string | undefined {
  const suffix = CHANNEL_PATHS[channel]?.[lookup.platform];
  if (suffix === undefined) return undefined;
  if (lookup.platform !== "win32") return lookup.exists(suffix) ? suffix : undefined;
  const env = lookup.env;
  const drive = env.HOMEDRIVE;
  const prefixes = [
    env.LOCALAPPDATA,
    env.PROGRAMFILES ?? env.ProgramFiles,
    env["PROGRAMFILES(X86)"] ?? env["ProgramFiles(x86)"],
    drive ? `${drive}\\Program Files` : undefined,
    drive ? `${drive}\\Program Files (x86)` : undefined,
  ].filter((p): p is string => !!p);
  for (const prefix of prefixes) {
    const path = `${prefix.replace(/[\\/]+$/, "")}\\${suffix}`;
    if (lookup.exists(path)) return path;
  }
  return undefined;
}

function revision(name: string, prefix: string): number {
  const n = Number(name.slice(prefix.length));
  return Number.isInteger(n) ? n : -1;
}

/**
 * The browsers the capturer would try, in order, among those present on disk (design 6.4,
 * step 2): the configured channel if set, else Chrome, then Edge; then a Chromium installed in
 * the factory's browsers folder. Never downloads, never looks in the user's home cache.
 */
export function findBrowsers(input: BrowserLookup): BrowserCandidate[] {
  const lookup: Required<BrowserLookup> = {
    channel: "",
    platform: process.platform,
    arch: process.arch,
    env: process.env,
    exists: existsSync,
    readDir: (path) => {
      try {
        return readdirSync(path);
      } catch {
        return [];
      }
    },
    ...input,
  } as Required<BrowserLookup>;
  const found: BrowserCandidate[] = [];
  const channels = input.channel ? [input.channel] : ["chrome", "msedge"];
  for (const channel of channels) {
    const name = CHANNEL_NAMES[channel] ?? channel;
    if (CHANNEL_PATHS[channel] === undefined) {
      // A channel this table does not know: let Playwright resolve it at launch.
      found.push({ label: `channel ${channel} (configured)`, launch: { channel } });
      continue;
    }
    const path = channelPath(channel, lookup);
    if (path !== undefined)
      found.push({ label: `${name} (channel ${channel})`, path, launch: { channel } });
  }
  const key = `${lookup.platform}-${lookup.arch}`;
  const entries = lookup.readDir(lookup.browsersDir);
  for (const kind of LOCAL_CHROMIUM) {
    const tokens = kind.exe[key];
    if (tokens === undefined) continue;
    const dirs = entries
      .filter((e) => e.startsWith(kind.prefix) && revision(e, kind.prefix) >= 0)
      .sort((a, b) => revision(b, kind.prefix) - revision(a, kind.prefix));
    for (const dir of dirs) {
      const path = join(lookup.browsersDir, dir, ...tokens);
      if (!lookup.exists(path)) continue;
      found.push({
        label: `Chromium ${revision(dir, kind.prefix)} in ${lookup.browsersDir}`,
        path,
        launch: { executablePath: path },
      });
      break;
    }
    if (found.some((c) => "executablePath" in c.launch)) break;
  }
  return found;
}

/** The manual install command the `no_browser` reason prints (the factory never runs it). */
export function browserInstallHint(browsersDir: string, platform = process.platform): string {
  const install = "corepack pnpm --filter @apptoria/adapters exec playwright-core install chromium";
  return platform === "win32"
    ? `$env:PLAYWRIGHT_BROWSERS_PATH = "${browsersDir}"; ${install}`
    : `PLAYWRIGHT_BROWSERS_PATH="${browsersDir}" ${install}`;
}

/** `no_browser` reason: no Chrome, no Edge, no Chromium in the browsers folder. */
export function noBrowserReason(browsersDir: string, platform = process.platform): string {
  return `no browser found (Google Chrome, Microsoft Edge, or a Chromium in ${browsersDir}). Install Chrome or Edge, or run from the factory folder: ${browserInstallHint(browsersDir, platform)}`;
}

/**
 * Loads `playwright-core` with `PLAYWRIGHT_BROWSERS_PATH` pointing at the factory's browsers
 * folder while the module initializes (it reads the variable once, at load), so even its own
 * lookups never reach the user's home cache. The variable is restored right after.
 */
export async function loadPlaywrightCore(browsersDir: string): Promise<ScreenshotDriver> {
  const previous = process.env.PLAYWRIGHT_BROWSERS_PATH;
  process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;
  try {
    const specifier = "playwright-core";
    const mod = (await import(specifier)) as ScreenshotDriver & { default?: ScreenshotDriver };
    return mod.chromium ? mod : (mod.default as ScreenshotDriver);
  } finally {
    if (previous === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previous;
  }
}

/** True for a request the page may make: loopback HTTP(S) or a non-network scheme. */
export function isLoopbackUrl(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol === "data:" || parsed.protocol === "blob:" || parsed.protocol === "about:") {
    return true;
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    host === "localhost" || host.endsWith(".localhost") || /^127\./.test(host) || host === "::1"
  );
}

function withoutAnthropic(env: Record<string, string | undefined>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined && !key.toUpperCase().startsWith("ANTHROPIC_")) out[key] = value;
  }
  return out;
}

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0]?.trim() || "unknown error";
}

/** The HTTP status of a `goto` result, when it has one. */
function responseStatus(response: unknown): number | undefined {
  if (typeof response !== "object" || response === null) return undefined;
  const status = (response as { status?: unknown }).status;
  if (typeof status !== "function") return undefined;
  const value = (status as () => unknown).call(response);
  return typeof value === "number" ? value : undefined;
}

/** How many times a port in the preview range is drawn again before giving up. */
const PORT_DRAWS = 10;

/** One free loopback port from the OS (listen on port 0, read it, close). */
export function osFreePort(): Promise<number> {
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

/**
 * A free port for the capture server (milestone 8 design item 7), never one in `avoid` (the
 * preview ports). Undefined when the OS gives none outside it.
 */
export async function freeCapturePort(
  avoid: readonly [number, number] = PREVIEW_DEFAULTS.portRange,
  draw: () => Promise<number> = osFreePort,
): Promise<number | undefined> {
  for (let i = 0; i < PORT_DRAWS; i++) {
    const port = await draw();
    if (port > 0 && (port < avoid[0] || port > avoid[1])) return port;
  }
  return undefined;
}

/** `baseUrl` with another port, without a trailing slash. */
export function withPort(baseUrl: string, port: number): string {
  const url = new URL(baseUrl);
  url.port = String(port);
  return url.toString().replace(/\/+$/, "");
}

export type PlaywrightScreenshotCapturerOptions = {
  /** `<home>/browsers` (decision 0015). */
  browsersDir: string;
  /** `<home>/tmp`: the browser's and the server's temp folder. */
  tempDir: string;
  /** `APPTORIA_BROWSER_CHANNEL`. */
  channel?: string;
  /** Test seam: loads the driver. Defaults to a dynamic import of `playwright-core`. */
  loadDriver?: () => Promise<ScreenshotDriver>;
  /** Test seam: the browsers to try. Defaults to `findBrowsers` on this machine. */
  locateBrowsers?: () => BrowserCandidate[];
  /** Test seam: environment the browser inherits (temp variables are always overridden). */
  baseEnv?: Record<string, string | undefined>;
  /** Test seam: server poll interval in ms. */
  pollMs?: number;
  /**
   * Test seam: the port the capture server gets (design item 7). Defaults to a free port from the
   * OS outside the preview ports; undefined keeps the product's own URL.
   */
  pickPort?: () => Promise<number | undefined>;
};

/**
 * Screenshots of the product UI with `playwright-core` (design 6.4). Never downloads a browser,
 * never throws for environment problems: every such case is a `skipped` result with a reason.
 */
export class PlaywrightScreenshotCapturer implements ScreenshotCapturer {
  constructor(private readonly options: PlaywrightScreenshotCapturerOptions) {}

  async capture(input: Parameters<ScreenshotCapturer["capture"]>[0]): Promise<ScreenshotCapture> {
    const { browsersDir, tempDir } = this.options;

    // 1. Driver.
    let driver: ScreenshotDriver;
    try {
      driver = await (this.options.loadDriver ?? (() => loadPlaywrightCore(browsersDir)))();
    } catch (error) {
      return {
        status: "skipped",
        code: "no_driver",
        reason: `playwright-core is not installed (${message(error)}); UI reviews are code-only. Run corepack pnpm install in the factory folder without skipping optional dependencies`,
      };
    }

    // 2. Browser, never downloading anything.
    try {
      mkdirSync(tempDir, { recursive: true });
    } catch (error) {
      return {
        status: "skipped",
        code: "error",
        reason: `temp folder ${tempDir}: ${message(error)}`,
      };
    }
    const candidates = (
      this.options.locateBrowsers ??
      (() =>
        findBrowsers({
          browsersDir,
          ...(this.options.channel ? { channel: this.options.channel } : {}),
        }))
    )();
    if (candidates.length === 0) {
      return { status: "skipped", code: "no_browser", reason: noBrowserReason(browsersDir) };
    }
    const env = {
      ...withoutAnthropic(this.options.baseEnv ?? process.env),
      TMPDIR: tempDir,
      TEMP: tempDir,
      TMP: tempDir,
    };
    let browser: DriverBrowser | undefined;
    const failures: string[] = [];
    for (const candidate of candidates) {
      try {
        browser = await driver.chromium.launch({
          headless: true,
          ...candidate.launch,
          env,
          timeout: LAUNCH_TIMEOUT_MS,
        });
        break;
      } catch (error) {
        failures.push(`${candidate.label}: ${message(error)}`);
      }
    }
    if (browser === undefined) {
      return {
        status: "skipped",
        code: "no_browser",
        reason: `no browser could be launched (${failures.join("; ")}). ${noBrowserReason(browsersDir)}`,
      };
    }

    // 3. Server on a free port (design item 7), 4. pages, 5. always stop the server tree.
    let started: DevServerStart | undefined;
    try {
      const notes: string[] = [];
      const own = input.baseUrl.replace(/\/+$/, "");
      const port = await (this.options.pickPort ?? (() => freeCapturePort()))();
      const freeUrl = port !== undefined ? withPort(own, port) : own;
      if (port === undefined) notes.push(`no free port was found; used ${own}`);
      // The product's own URL is a fallback only when nothing answered there before the start, so
      // a server another program left running is never captured.
      const fallback = freeUrl !== own && !(await answers(own, 1000)) ? own : undefined;
      started = await startDevServer({
        cwd: input.cwd,
        command: input.start,
        baseUrl: freeUrl,
        ...(fallback !== undefined ? { fallbackProbeUrl: fallback } : {}),
        readyTimeoutMs: input.readyTimeoutMs,
        tempDir,
        ...(input.signal ? { signal: input.signal } : {}),
        ...(this.options.pollMs !== undefined ? { pollMs: this.options.pollMs } : {}),
      });
      if (!started.ok) return { status: "skipped", code: started.code, reason: started.reason };
      if (started.url !== freeUrl) {
        notes.push(`the start command ignored PORT=${port}; used ${started.url}`);
      }
      const shot = await this.shoot(browser, { ...input, baseUrl: started.url });
      return shot.status === "captured" ? { ...shot, baseUrl: started.url, notes } : shot;
    } catch (error) {
      return { status: "skipped", code: "error", reason: `screenshots failed: ${message(error)}` };
    } finally {
      if (started?.ok) await started.server.stop();
      await browser.close().catch(() => {});
    }
  }

  private async shoot(
    browser: DriverBrowser,
    input: Parameters<ScreenshotCapturer["capture"]>[0],
  ): Promise<ScreenshotCapture> {
    const shots: Extract<ScreenshotCapture, { status: "captured" }>["shots"] = [];
    const missed: NonNullable<Extract<ScreenshotCapture, { status: "captured" }>["missed"]> = [];
    const problems: string[] = [];
    const base = input.baseUrl.replace(/\/+$/, "");
    for (const viewport of ["desktop", "mobile"] as const) {
      const pages = input.pages.filter((p) =>
        (p.viewports ?? ["desktop", "mobile"]).includes(viewport),
      );
      if (pages.length === 0) continue;
      const size = VIEWPORTS[viewport];
      const context = await browser.newContext({
        viewport: size,
        ...(viewport === "mobile" ? { isMobile: true, hasTouch: true, deviceScaleFactor: 1 } : {}),
      });
      try {
        await context.route("**/*", (route) =>
          isLoopbackUrl(route.request().url()) ? route.continue() : route.abort(),
        );
        for (const page of pages) {
          if (input.signal?.aborted) {
            problems.push("cancelled");
            break;
          }
          const url = `${base}${page.path}`;
          try {
            const tab = await context.newPage();
            const response = await tab.goto(url, {
              waitUntil: "load",
              timeout: NAVIGATION_TIMEOUT_MS,
            });
            const status = responseStatus(response);
            if (status !== undefined && (status < 200 || status >= 300) && status !== 304) {
              // Design item 1: recorded for the reviewers, never a failure of the step.
              const reason = `HTTP ${status}`;
              missed.push({ page: page.name, viewport, url, reason });
              problems.push(`${page.name} (${viewport}) ${url}: ${reason}`);
              continue;
            }
            await tab.waitForTimeout(SETTLE_MS);
            const scrolled = Number(
              await tab.evaluate(
                "Math.max(document.documentElement.scrollHeight, document.body ? document.body.scrollHeight : 0)",
              ),
            );
            const height = Math.min(
              Math.max(Number.isFinite(scrolled) ? scrolled : 0, size.height),
              MAX_SHOT_HEIGHT,
            );
            const png = await tab.screenshot({
              fullPage: true,
              clip: { x: 0, y: 0, width: size.width, height },
            });
            shots.push({ page: page.name, viewport, url, png });
          } catch (error) {
            missed.push({ page: page.name, viewport, url, reason: message(error) });
            problems.push(`${page.name} (${viewport}) ${url}: ${message(error)}`);
          }
        }
      } finally {
        await context.close().catch(() => {});
      }
    }
    if (shots.length === 0) {
      return {
        status: "skipped",
        code: "error",
        reason: `no page could be captured: ${problems.join("; ") || "no pages"}`,
      };
    }
    return { status: "captured", shots, problems, missed };
  }
}
