import type { Clock } from "@apptoria/core";

/** One periodic job of the runner (design 5.8): stale waits, log rotation, the daily backup. */
export type HousekeepingJob = {
  name: string;
  /**
   * Whether the job should start now. `lastStartedAt` is when this runner last started it
   * (undefined before the first run), so an interval job is due at once after a runner start.
   */
  isDue(now: Date, lastStartedAt: Date | undefined): boolean | Promise<boolean>;
  /** Does the work. The returned line, if any, goes to the runner log. */
  run(): Promise<string | undefined>;
};

export const HOUR_MS = 3600_000;

/** A due rule for a job that runs every `ms`, and once right after the runner starts. */
export function every(ms: number): HousekeepingJob["isDue"] {
  return (now, last) => last === undefined || now.getTime() - last.getTime() >= ms;
}

/**
 * Starts due housekeeping jobs, at most one at a time (design 5.1 and 5.5, step 7): a job that
 * runs long (a backup) holds the others back until it ends, and never runs twice at once. A job
 * runs in the background of the loop, and a failure is logged, never thrown.
 */
export class Housekeeping {
  private readonly lastStarted = new Map<string, Date>();
  private current: { name: string; done: Promise<void> } | undefined;

  constructor(
    private readonly jobs: HousekeepingJob[],
    private readonly deps: { clock: Pick<Clock, "now">; log?: (line: string) => void },
  ) {}

  /** The job running now, if any. */
  get running(): string | undefined {
    return this.current?.name;
  }

  /** Starts the first due job when none is running. Returns its name, or undefined. */
  async tick(): Promise<string | undefined> {
    if (this.current) return undefined;
    for (const job of this.jobs) {
      const now = this.deps.clock.now();
      let due: boolean;
      try {
        due = await job.isDue(now, this.lastStarted.get(job.name));
      } catch (error) {
        this.log(`Housekeeping ${job.name}: could not check whether it is due: ${message(error)}`);
        continue;
      }
      if (!due) continue;
      this.lastStarted.set(job.name, now);
      const entry = { name: job.name, done: Promise.resolve() };
      this.current = entry;
      entry.done = this.runJob(job).finally(() => {
        if (this.current === entry) this.current = undefined;
      });
      return job.name;
    }
    return undefined;
  }

  /** Resolves when no job is running (the loop waits for it before the runner stops). */
  async idle(): Promise<void> {
    while (this.current) await this.current.done;
  }

  private async runJob(job: HousekeepingJob): Promise<void> {
    try {
      const line = await job.run();
      if (line) this.log(`Housekeeping ${job.name}: ${line}`);
    } catch (error) {
      this.log(`Housekeeping ${job.name} failed: ${message(error)}`);
    }
  }

  private log(line: string): void {
    this.deps.log?.(line);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
