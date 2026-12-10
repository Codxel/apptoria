import { spawn as nodeSpawn, type SpawnOptions } from "node:child_process";
import type { DesktopNotifier } from "@apptoria/core";

/** How long the PowerShell process may live before it is killed. */
export const TOAST_TIMEOUT_MS = 10_000;
const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 400;

/**
 * The fixed toast script (milestone 8 item 28). The title and the body come only from the
 * environment variables `APPTORIA_TOAST_TITLE` and `APPTORIA_TOAST_BODY` and become XML text nodes,
 * so task text is never part of the script and can never run. `Windows.UI.Notifications` first;
 * when it is not available, a `NotifyIcon` balloon.
 */
export const TOAST_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$title = [string]$env:APPTORIA_TOAST_TITLE",
  "$body = [string]$env:APPTORIA_TOAST_BODY",
  "try {",
  "  [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null",
  "  [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null",
  "  $xml = New-Object Windows.Data.Xml.Dom.XmlDocument",
  "  $xml.LoadXml('<toast><visual><binding template=\"ToastGeneric\"><text></text><text></text></binding></visual></toast>')",
  "  $texts = $xml.GetElementsByTagName('text')",
  "  $texts.Item(0).AppendChild($xml.CreateTextNode($title)) | Out-Null",
  "  $texts.Item(1).AppendChild($xml.CreateTextNode($body)) | Out-Null",
  "  $toast = [Windows.UI.Notifications.ToastNotification]::new($xml)",
  "  $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  "  [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)",
  "} catch {",
  "  Add-Type -AssemblyName System.Windows.Forms",
  "  Add-Type -AssemblyName System.Drawing",
  "  $icon = New-Object System.Windows.Forms.NotifyIcon",
  "  $icon.Icon = [System.Drawing.SystemIcons]::Information",
  "  $icon.BalloonTipTitle = $title",
  "  $icon.BalloonTipText = $body",
  "  $icon.Visible = $true",
  "  $icon.ShowBalloonTip(6000)",
  "  Start-Sleep -Seconds 7",
  "  $icon.Dispose()",
  "}",
].join("\n");

/** Variables PowerShell needs to start; nothing else of the factory environment is passed. */
const PASSED_ENV = [
  "SystemRoot",
  "SYSTEMROOT",
  "windir",
  "WINDIR",
  "SystemDrive",
  "PATH",
  "Path",
  "PATHEXT",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "USERNAME",
  "APPDATA",
  "LOCALAPPDATA",
  "HOMEDRIVE",
  "HOMEPATH",
  "PSModulePath",
  "ProgramFiles",
  "ProgramData",
  "COMPUTERNAME",
];

/** Control characters and line breaks become spaces; the text is trimmed to a short length. */
function clean(text: string, max: number): string {
  const spaced = Array.from(text, (ch) => {
    const code = ch.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? " " : ch;
  }).join("");
  const flat = spaced.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 3)}...` : flat;
}

export type ToastCommand = {
  file: string;
  args: string[];
  env: Record<string, string>;
};

/**
 * The command that shows one toast: `powershell.exe -NoProfile -NonInteractive -EncodedCommand`
 * with the fixed script (UTF-16 LE, base64, as PowerShell expects), and the text in the
 * environment only.
 */
export function toastCommand(
  n: { title: string; body: string },
  baseEnv: NodeJS.ProcessEnv = process.env,
): ToastCommand {
  const env: Record<string, string> = {};
  for (const key of PASSED_ENV) {
    const value = baseEnv[key];
    if (value !== undefined) env[key] = value;
  }
  env.APPTORIA_TOAST_TITLE = clean(n.title, MAX_TITLE_CHARS);
  env.APPTORIA_TOAST_BODY = clean(n.body, MAX_BODY_CHARS);
  return {
    file: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-WindowStyle",
      "Hidden",
      "-EncodedCommand",
      Buffer.from(TOAST_SCRIPT, "utf16le").toString("base64"),
    ],
    env,
  };
}

/** The part of `child_process.spawn` the notifier uses, so tests never start PowerShell. */
export type ToastSpawn = (
  file: string,
  args: string[],
  options: SpawnOptions,
) => {
  once(event: "error", listener: (error: Error) => void): unknown;
  once(event: "spawn", listener: () => void): unknown;
  unref(): void;
};

/**
 * `DesktopNotifier` for Windows (milestone 8 item 28): one detached PowerShell process per toast,
 * killed after 10 seconds. On other systems, or once a spawn failed, it does nothing and logs the
 * reason once. Nothing is installed.
 */
export class WindowsToastNotifier implements DesktopNotifier {
  private readonly platform: NodeJS.Platform;
  private readonly spawn: ToastSpawn;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: (line: string) => void;
  private disabled: string | undefined;
  private logged = false;

  constructor(
    options: {
      platform?: NodeJS.Platform;
      spawn?: ToastSpawn;
      env?: NodeJS.ProcessEnv;
      log?: (line: string) => void;
    } = {},
  ) {
    this.platform = options.platform ?? process.platform;
    this.spawn = options.spawn ?? (nodeSpawn as unknown as ToastSpawn);
    this.env = options.env ?? process.env;
    this.log = options.log ?? (() => undefined);
    if (this.platform !== "win32") {
      this.disabled = `desktop notifications are shown on Windows only (this system: ${this.platform})`;
    }
  }

  private logOnce(reason: string): void {
    if (this.logged) return;
    this.logged = true;
    this.log(`Desktop notifications off: ${reason}`);
  }

  async show(n: { title: string; body: string }): Promise<void> {
    if (this.disabled !== undefined) {
      this.logOnce(this.disabled);
      return;
    }
    const command = toastCommand(n, this.env);
    await new Promise<void>((resolvePromise) => {
      const fail = (detail: string) => {
        this.disabled = detail;
        this.logOnce(detail);
        resolvePromise();
      };
      try {
        const child = this.spawn(command.file, command.args, {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: command.env,
          timeout: TOAST_TIMEOUT_MS,
          shell: false,
        });
        child.once("error", (error) => fail(`${command.file} could not start: ${error.message}`));
        child.once("spawn", () => {
          child.unref();
          resolvePromise();
        });
      } catch (error) {
        fail(`${command.file} could not start: ${(error as Error).message}`);
      }
    });
  }
}
