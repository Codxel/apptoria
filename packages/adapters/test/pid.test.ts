import { describe, expect, it } from "vitest";
import { beforeBoot, bootTime, isAlive } from "../src/process/pid.js";
import { SystemClock } from "../src/system/system-clock.js";

describe("pid helpers", () => {
  it("tells live pids from dead ones", () => {
    expect(isAlive(process.pid)).toBe(true);
    expect(isAlive(2147483646)).toBe(false);
    expect(isAlive(0)).toBe(false);
    expect(isAlive(-1)).toBe(false);
    expect(isAlive(1.5)).toBe(false);
  });

  it("puts the boot time in the past and dates before it before the boot", () => {
    const now = new Date();
    expect(bootTime(now).getTime()).toBeLessThanOrEqual(now.getTime());
    expect(beforeBoot("2000-01-01T00:00:00.000Z", now)).toBe(true);
    expect(beforeBoot(now.toISOString(), now)).toBe(false);
    expect(beforeBoot("not a date", now)).toBe(false);
  });
});

describe("SystemClock", () => {
  it("gives local midnight and sleeps", async () => {
    const clock = new SystemClock();
    const d = new Date(2026, 11, 7, 15, 30, 12);
    expect(clock.startOfLocalDay(d)).toEqual(new Date(2026, 11, 7));
    const before = Date.now();
    await clock.sleep(5);
    expect(Date.now() - before).toBeGreaterThanOrEqual(4);
    expect(Math.abs(clock.now().getTime() - Date.now())).toBeLessThan(1000);
  });
});
