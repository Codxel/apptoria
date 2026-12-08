import { spawn as nodeSpawn } from "node:child_process";
import { PREVIEW_URL_PATTERN, type UrlOpener } from "@apptoria/core";

export type BrowserCommand = { file: string; args: string[] };

/**
 * The command that opens a URL in the default browser (milestone 6 design 11.1): `cmd /c start ""
 * <url>` on Windows (the empty title keeps `start` from reading the URL as one), `open <url>` on
 * macOS, and `xdg-open <url>` elsewhere.
 */
export function browserCommand(
  url: string,
  platform: NodeJS.Platform = process.platform,
): BrowserCommand {
  if (platform === "win32") return { file: "cmd", args: ["/c", "start", "", url] };
  if (platform === "darwin") return { file: "open", args: [url] };
  return { file: "xdg-open", args: [url] };
}

/** Starts a command without waiting for it. Resolves once it started or failed to start. */
export type SpawnDetached = (
  file: string,
  args: string[],
) => Promise<{ ok: true } | { ok: false; detail: string }>;

const spawnDetached: SpawnDetached = (file, args) =>
  new Promise((resolvePromise) => {
    try {
      const child = nodeSpawn(file, args, {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
      });
      child.once("error", (error) =>
        resolvePromise({ ok: false, detail: `${file} could not start: ${error.message}` }),
      );
      child.once("spawn", () => {
        child.unref();
        resolvePromise({ ok: true });
      });
    } catch (error) {
      resolvePromise({ ok: false, detail: `${file} could not start: ${String(error)}` });
    }
  });

/**
 * `UrlOpener` on this machine. Only `apptoria preview --open` uses it; a URL that is not a local
 * preview URL is refused before anything starts.
 */
export class LocalUrlOpener implements UrlOpener {
  private readonly platform: NodeJS.Platform;
  private readonly spawn: SpawnDetached;

  constructor(options: { platform?: NodeJS.Platform; spawn?: SpawnDetached } = {}) {
    this.platform = options.platform ?? process.platform;
    this.spawn = options.spawn ?? spawnDetached;
  }

  /** The command this machine uses, for `apptoria doctor`. */
  command(): string {
    return browserCommand("<url>", this.platform).file;
  }

  async open(url: string): Promise<{ ok: true } | { ok: false; detail: string }> {
    if (!PREVIEW_URL_PATTERN.test(url)) {
      return {
        ok: false,
        detail: `refused to open ${JSON.stringify(url)}: not a local preview URL`,
      };
    }
    const { file, args } = browserCommand(url, this.platform);
    return this.spawn(file, args);
  }
}
