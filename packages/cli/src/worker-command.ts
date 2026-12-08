import {
  CompositeNotifier,
  FileNotifier,
  LeaseKeeper,
  makeScrubber,
  TerminalNotifier,
} from "@apptoria/adapters";
import { loadRuntimeEnv, type TaskRecord, WORKER_EXIT } from "@apptoria/core";
import { isRunnable, runnerSettings, TaskLockedError } from "@apptoria/orchestrator";
import { compose } from "./compose.js";
import { type Io, lineWriter } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { runnerPaths } from "./runner-process.js";
import { parse, requireTaskId, UsageError } from "./task-command.js";

/**
 * `apptoria worker T-NNNN --lease <id>` (design 5.4, internal, not in the help): the foreground
 * run plus a lease keeper, started by the runner. Its output is the task log, scrubbed. Exits
 * with `WORKER_EXIT`: 0 settled, 10 yielded, 11 locked, 12 no live lease for this task, 1
 * crashed (the lease is left to the runner, which releases it as crashed).
 */
export async function workerCommand(argv: string[], ioIn: Io): Promise<number> {
  const { values, positionals } = parse(argv, { lease: { type: "string" } });
  const id = requireTaskId(positionals, "apptoria worker T-NNNN --lease <id>");
  if (typeof values.lease !== "string" || !values.lease) {
    throw new UsageError("Missing --lease <id>");
  }
  const scrub = makeScrubber(ioIn.env);
  const out = (line: string) => ioIn.out(scrub(line));
  const err = (line: string) => ioIn.err(scrub(line));
  const io: Io = { ...ioIn, out, err, stdout: lineWriter(out), isTTY: false };
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const config = await loadFactoryConfig(env.configPath);
  const notifier = new CompositeNotifier([
    new FileNotifier(runnerPaths(env).notices),
    new TerminalNotifier({ output: lineWriter(out) }),
  ]);
  const app = compose(env, config, io, { interactive: false, notifier });
  try {
    // Only a lease that is live for this very task: the worker cannot run a task outside the
    // queue (design section 12).
    const lease = (await app.store.liveLeases(env.tenantId)).find(
      (l) => l.leaseId === values.lease && l.taskId === id,
    );
    if (!lease) {
      err(`No live lease ${values.lease} for ${id}; nothing to do.`);
      return WORKER_EXIT.leaseInvalid;
    }
    const settings = runnerSettings(config);
    const keeper = new LeaseKeeper(app.store, lease, {
      leaseMs: settings.leaseMs,
      heartbeatMs: settings.heartbeatMs,
      log: err,
    });
    if (!(await keeper.start())) {
      err(`The lease on ${id} ended before the worker started.`);
      return WORKER_EXIT.leaseInvalid;
    }
    out(`Worker ${process.pid} runs ${id} from ${lease.stateAtClaim}.`);
    let record: TaskRecord;
    try {
      record = await app.orchestrator.run(env.tenantId, id, {
        shouldContinue: () => !keeper.stop,
      });
    } catch (error) {
      if (error instanceof TaskLockedError) {
        await keeper.release("locked");
        err(error.message);
        return WORKER_EXIT.locked;
      }
      keeper.halt();
      err(`Error: ${(error as Error).message}`);
      return WORKER_EXIT.crashed;
    }
    if (keeper.stop && isRunnable(record.state)) {
      await keeper.release("yielded");
      out(`${id} stopped at ${record.state} as asked; the runner continues it later.`);
      return WORKER_EXIT.yielded;
    }
    await keeper.release("settled");
    out(`${id} is ${record.state}${record.note ? `: ${record.note}` : ""}`);
    return WORKER_EXIT.settled;
  } finally {
    await app.close();
  }
}
