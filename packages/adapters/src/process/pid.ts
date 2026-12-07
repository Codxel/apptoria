import { readFileSync } from "node:fs";
import { hostname, uptime } from "node:os";
import type { Liveness } from "@apptoria/core";

function errorCode(error: unknown): string | undefined {
  return typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/**
 * On Linux, a process that exited but was not reaped yet (a zombie, state Z) still answers
 * signal 0. It is not running, so it does not count as alive.
 */
function isZombie(pid: number): boolean {
  if (process.platform !== "linux") return false;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
  } catch {
    return false;
  }
}

/** True if a process with this pid exists (EPERM means it exists but belongs to someone else). */
export function isAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return errorCode(error) === "EPERM";
  }
  return !isZombie(pid);
}

/** When this machine booted, from the system uptime. */
export function bootTime(now: Date = new Date()): Date {
  return new Date(now.getTime() - uptime() * 1000);
}

/**
 * Slack for comparing a recorded time with the boot time, which is derived from the uptime and
 * can be off by a second or so. A reboot takes far longer than this.
 */
const BOOT_SLACK_MS = 5000;

/**
 * True if `at` (an ISO time recorded by some process on this machine) is from before the last
 * boot, so the process that recorded it cannot be running now, even if its pid was reused.
 */
export function beforeBoot(at: string, now: Date = new Date()): boolean {
  const time = Date.parse(at);
  if (Number.isNaN(time)) return false;
  return time < bootTime(now).getTime() - BOOT_SLACK_MS;
}

/** The liveness facts of this machine for the dead-lease and dead-runner rules. */
export function localLiveness(now: Date = new Date()): Liveness {
  return { host: hostname(), now, isAlive, beforeBoot };
}
