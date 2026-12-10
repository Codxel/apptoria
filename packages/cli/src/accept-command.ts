import {
  ACCEPT_STATES,
  AcceptRefusedError,
  type ListedFinding,
  listFindings,
} from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import {
  continueAndReport,
  EXIT,
  FOREGROUND_OPTION,
  parse,
  readUserFile,
  requireTaskId,
  setup,
  UsageError,
} from "./task-command.js";

export const ACCEPT_USAGE =
  'apptoria accept T-NNNN [<findingId>...] --reason "<text>" | --reason-file <path> [--foreground]';

const oneLine = (text: string, max = 100) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max - 3)}...` : line;
};

/** One line per finding: id, severity, reviewer, title, and whether it is accepted. */
export function findingLines(findings: readonly ListedFinding[]): string[] {
  return findings.map((f) => {
    const where = f.file ? ` ${f.file}${f.line !== undefined ? `:${f.line}` : ""}` : "";
    const mark = f.accepted
      ? `  [accepted: "${oneLine(f.accepted.reason, 60)}"]`
      : f.refusal
        ? "  [cannot be accepted]"
        : "";
    return `  ${f.id.padEnd(8)} ${f.severity.padEnd(8)} ${f.reviewer.padEnd(8)} ${oneLine(f.title)}${where}${mark}`;
  });
}

/** The reason from `--reason` or `--reason-file` (never both). */
async function reasonFrom(values: {
  reason?: string | boolean | undefined;
  "reason-file"?: string | boolean | undefined;
}): Promise<string | undefined> {
  const file = values["reason-file"];
  if (typeof file !== "string") {
    return typeof values.reason === "string" ? values.reason.trim() : undefined;
  }
  if (values.reason !== undefined) throw new UsageError("Use --reason or --reason-file, not both");
  return (await readUserFile(file)).trim();
}

/**
 * `apptoria accept T-NNNN [<findingId>...] --reason "<text>"` (milestone 8 design item 4). Without
 * ids it lists the findings of the latest review round and exits 0. With ids it records them as
 * accepted by the Operator; when every change the current verdict asked for is accepted, a
 * blocked task moves on with no model call before the verdict. Exit 0 recorded, 2 refused
 * (nothing written), 1 usage.
 */
export async function acceptCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    reason: { type: "string" },
    "reason-file": { type: "string" },
    ...FOREGROUND_OPTION,
  });
  const id = requireTaskId(positionals, ACCEPT_USAGE);
  const ids = positionals.slice(1).map((p) => p.trim().toUpperCase());
  const reason = ids.length > 0 ? await reasonFrom(values) : undefined;
  if (ids.length > 0 && !reason) {
    throw new UsageError(`Accepting a finding needs a reason: ${ACCEPT_USAGE}`);
  }
  const { env, app } = await setup(io, false);
  const prefix = commandPrefix(io.env);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    const ref = { tenantId: env.tenantId, taskId: id };

    if (ids.length === 0) {
      const list = await listFindings(app.runLog, ref);
      if (!list || list.findings.length === 0) {
        io.out(`${id} has no findings to accept${list ? ` in review round ${list.round}` : ""}.`);
        return EXIT.ok;
      }
      io.out(`Findings of review round ${list.round} of ${id}:`);
      for (const line of findingLines(list.findings)) io.out(line);
      if (!ACCEPT_STATES.has(record.state)) {
        io.out(
          `${id} is ${record.state}; findings can be accepted while it is blocked or waits for your review.`,
        );
      } else {
        io.out(`Accept: ${prefix} accept ${id} <findingId>... --reason "<why it is fine>"`);
      }
      return EXIT.ok;
    }

    let result: Awaited<ReturnType<typeof app.orchestrator.acceptFindings>>;
    try {
      result = await app.orchestrator.acceptFindings(env.tenantId, id, {
        findingIds: ids,
        reason: reason as string,
        acceptedBy: env.operator,
      });
    } catch (error) {
      if (!(error instanceof AcceptRefusedError)) throw error;
      io.err(`Not accepted. ${error.message}`);
      if (/critical security/.test(error.message)) {
        io.err(
          `Send it back with your comments: ${prefix} reject ${id} --comments "<what to change>", or fix the code.`,
        );
      } else {
        io.err(`List the findings: ${prefix} accept ${id}`);
      }
      return EXIT.blocked;
    }
    const done = result.accepted.map((a) => a.findingId);
    if (done.length > 0) {
      io.out(`Accepted ${done.join(", ")} of review round ${result.round}: "${reason}"`);
    }
    if (result.already.length > 0) io.out(`Already accepted: ${result.already.join(", ")}`);
    if (result.moved) {
      io.out(
        `Every change requested in round ${result.round} is accepted; ${id} moves on without a new review.`,
      );
      return await continueAndReport(app, io, env.tenantId, id, {
        foreground: Boolean(values.foreground),
      });
    }
    if (result.record.state === "blocked") {
      if (result.remaining.length > 0) {
        io.out(`Still open: ${result.remaining.join(", ")}`);
      } else if (result.stayReason) {
        io.out(`${id} stays blocked: ${result.stayReason}.`);
      }
      io.out(
        `Send the rest to the builder: ${prefix} resume ${id}  (accepted findings are left out)`,
      );
    } else {
      io.out(
        `Recorded. Approve or send back: ${prefix} approve ${id}  or  ${prefix} reject ${id} --comments "<what to change>"`,
      );
    }
    return EXIT.ok;
  } finally {
    await app.close();
  }
}
