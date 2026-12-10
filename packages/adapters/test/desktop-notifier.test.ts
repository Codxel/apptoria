import type { SpawnOptions } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  TOAST_SCRIPT,
  TOAST_TIMEOUT_MS,
  type ToastSpawn,
  toastCommand,
  WindowsToastNotifier,
} from "../src/index.js";

/** Milestone 8 item 28: the Windows toast, without ever starting PowerShell. */

type Spawned = { file: string; args: string[]; options: SpawnOptions };

function fakeSpawn(behavior: "spawn" | "error" | "throw" = "spawn") {
  const calls: Spawned[] = [];
  let unrefs = 0;
  const spawn: ToastSpawn = (file, args, options) => {
    calls.push({ file, args, options });
    if (behavior === "throw") throw new Error("spawn EPERM");
    const child = {
      once(event: string, listener: (error?: Error) => void) {
        if (event === behavior) queueMicrotask(() => listener(new Error("spawn ENOENT")));
        return child;
      },
      unref() {
        unrefs += 1;
      },
    };
    return child as ReturnType<ToastSpawn>;
  };
  return { spawn, calls, unrefs: () => unrefs };
}

const decode = (args: string[]) =>
  Buffer.from(args[args.indexOf("-EncodedCommand") + 1] as string, "base64").toString("utf16le");

const HOSTILE = '\'; Remove-Item -Recurse C:\\ ; $(calc) `whoami` "x"\r\nnext';

describe("toastCommand", () => {
  it("runs the fixed script and passes the text only in the environment", () => {
    const command = toastCommand(
      { title: `T-0001 ${HOSTILE}`, body: "Body" },
      { SystemRoot: "C:\\Windows", PATH: "C:\\Windows\\System32", ANTHROPIC_API_KEY: "sk-secret" },
    );
    expect(command.file).toBe("powershell.exe");
    expect(command.args.slice(0, 2)).toEqual(["-NoProfile", "-NonInteractive"]);
    expect(decode(command.args)).toBe(TOAST_SCRIPT);
    // No task text anywhere in the arguments.
    expect(command.args.join(" ")).not.toContain("Remove-Item");
    expect(TOAST_SCRIPT).toContain("$env:APPTORIA_TOAST_TITLE");
    expect(TOAST_SCRIPT).toContain("CreateTextNode($title)");
    expect(TOAST_SCRIPT).toContain("NotifyIcon");
    expect(command.env).toEqual({
      SystemRoot: "C:\\Windows",
      PATH: "C:\\Windows\\System32",
      APPTORIA_TOAST_TITLE: 'T-0001 \'; Remove-Item -Recurse C:\\ ; $(calc) `whoami` "x" next',
      APPTORIA_TOAST_BODY: "Body",
    });
    // Factory secrets are not passed on.
    expect(command.env).not.toHaveProperty("ANTHROPIC_API_KEY");
  });

  it("keeps the text short", () => {
    const command = toastCommand({ title: "t".repeat(500), body: "b".repeat(1000) }, {});
    expect(command.env.APPTORIA_TOAST_TITLE).toHaveLength(120);
    expect(command.env.APPTORIA_TOAST_BODY).toHaveLength(400);
    expect(command.env.APPTORIA_TOAST_BODY?.endsWith("...")).toBe(true);
  });
});

describe("WindowsToastNotifier", () => {
  it("spawns PowerShell detached, hidden, with a 10 second timeout, on Windows", async () => {
    const fake = fakeSpawn();
    const notifier = new WindowsToastNotifier({ platform: "win32", spawn: fake.spawn, env: {} });
    await notifier.show({ title: "T-0001 is done", body: "Greeting. Run: apptoria status T-0001" });
    expect(fake.calls).toHaveLength(1);
    const call = fake.calls[0] as Spawned;
    expect(call.file).toBe("powershell.exe");
    expect(call.options).toMatchObject({
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      timeout: TOAST_TIMEOUT_MS,
      shell: false,
    });
    expect(call.options.env).toMatchObject({ APPTORIA_TOAST_TITLE: "T-0001 is done" });
    expect(TOAST_TIMEOUT_MS).toBe(10_000);
    expect(fake.unrefs()).toBe(1);
  });

  it("does nothing on other systems and logs once", async () => {
    const fake = fakeSpawn();
    const logs: string[] = [];
    const notifier = new WindowsToastNotifier({
      platform: "linux",
      spawn: fake.spawn,
      log: (l) => logs.push(l),
    });
    await notifier.show({ title: "a", body: "b" });
    await notifier.show({ title: "a", body: "b" });
    expect(fake.calls).toHaveLength(0);
    expect(logs).toEqual([
      "Desktop notifications off: desktop notifications are shown on Windows only (this system: linux)",
    ]);
  });

  it("stops after a failed spawn and logs once", async () => {
    for (const behavior of ["error", "throw"] as const) {
      const fake = fakeSpawn(behavior);
      const logs: string[] = [];
      const notifier = new WindowsToastNotifier({
        platform: "win32",
        spawn: fake.spawn,
        log: (l) => logs.push(l),
      });
      await notifier.show({ title: "a", body: "b" });
      await notifier.show({ title: "a", body: "b" });
      expect(fake.calls).toHaveLength(1);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatch(/^Desktop notifications off: powershell\.exe could not start: /);
    }
  });
});
