import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { ProjectLockName, ProjectLocks, ProjectRef } from "@apptoria/core";
import { acquirePidLock } from "./pid-lock.js";

const SEGMENT = /^[A-Za-z0-9._-]+$/;

function checkSegment(kind: string, value: string): void {
  if (!SEGMENT.test(value) || value === "." || value === "..") {
    throw new Error(`Invalid ${kind} for a lock file name: ${JSON.stringify(value)}`);
  }
}

export type FsProjectLocksOptions = {
  /** `<APPTORIA_HOME>/locks`. */
  dir: string;
  /** Time between attempts while waiting. Default 100 ms. */
  pollMs?: number;
};

/**
 * `ProjectLocks` over pid lock files (milestone 5 design 4.2): one file per product and name in
 * `<home>/locks`, `<tenant>--<project>--<name>.lock`. A lock whose process is gone, or that was
 * created before the last boot, is stale and taken over. Phase 2: an advisory lock.
 */
export class FsProjectLocks implements ProjectLocks {
  private readonly dir: string;
  private readonly pollMs: number;

  constructor(options: FsProjectLocksOptions) {
    this.dir = resolve(options.dir);
    this.pollMs = options.pollMs ?? 100;
  }

  /** The lock file of a product and name. */
  path(ref: ProjectRef, name: string): string {
    checkSegment("tenant id", ref.tenantId);
    checkSegment("project id", ref.projectId);
    checkSegment("lock name", name);
    return join(this.dir, `${ref.tenantId}--${ref.projectId}--${name}.lock`);
  }

  async acquire(
    ref: ProjectRef,
    name: ProjectLockName,
    waitMs: number,
  ): Promise<{ release(): Promise<void> } | undefined> {
    const file = this.path(ref, name);
    await mkdir(this.dir, { recursive: true });
    const deadline = Date.now() + Math.max(0, waitMs);
    for (;;) {
      const lock = await acquirePidLock(file);
      if (lock) return lock;
      const left = deadline - Date.now();
      if (left <= 0) return undefined;
      await new Promise((r) => setTimeout(r, Math.min(this.pollMs, left)));
    }
  }
}
