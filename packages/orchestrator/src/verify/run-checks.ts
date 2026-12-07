import type { CiCheck, CiCheckName, CommandRunner } from "@apptoria/core";
import { NO_TEST_COMMAND, type VerifyPlan } from "./discover.js";

export const CHECK_TIMEOUT_MS = 10 * 60_000;
const TAIL_CHARS = 8000;

export function tail(text: string, max = TAIL_CHARS): string {
  return text.length > max ? text.slice(text.length - max) : text;
}

export type CheckRun = { checks: CiCheck[]; logs: Partial<Record<CiCheckName, string>> };

/**
 * Runs install (when the plan has one), then lint, types, and test through the `CommandRunner`.
 * Every check runs even if an earlier one fails, so the builder gets the whole picture. Tests are
 * mandatory; lint and types are skipped when the project has none.
 */
export async function runChecks(input: {
  commands: CommandRunner;
  cwd: string;
  plan: VerifyPlan;
  timeoutMs?: number;
}): Promise<CheckRun> {
  const timeoutMs = input.timeoutMs ?? CHECK_TIMEOUT_MS;
  const checks: CiCheck[] = [];
  const logs: CheckRun["logs"] = {};
  const env = { CI: "1", FORCE_COLOR: "0" };

  const runOne = async (name: CiCheckName, command: string): Promise<CiCheck> => {
    const result = await input.commands.run({ cwd: input.cwd, command, timeoutMs, env });
    logs[name] = `$ ${command}\n${result.output}`;
    const passed = !result.timedOut && result.exitCode === 0;
    return {
      name,
      status: passed ? "passed" : "failed",
      command,
      exitCode: result.exitCode,
      durationMs: Math.max(0, Math.round(result.durationMs)),
      outputTail: tail(result.output),
      ...(result.timedOut ? { reason: `Timed out after ${Math.round(timeoutMs / 1000)} s` } : {}),
    };
  };

  if (input.plan.install) checks.push(await runOne("install", input.plan.install));
  for (const name of ["lint", "types"] as const) {
    const command = input.plan[name];
    checks.push(
      command
        ? await runOne(name, command)
        : {
            name,
            status: "skipped",
            durationMs: 0,
            outputTail: "",
            reason: `No ${name} command found`,
          },
    );
  }
  checks.push(
    input.plan.test
      ? await runOne("test", input.plan.test)
      : { name: "test", status: "failed", durationMs: 0, outputTail: "", reason: NO_TEST_COMMAND },
  );
  return { checks, logs };
}
