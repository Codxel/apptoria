import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { defaultBranchOf, FileNotifier, FsRunLog, git, SqliteTaskStore } from "@apptoria/adapters";
import { loadRuntimeEnv } from "@apptoria/core";
import {
  evaluateMergeGate,
  type MergeGateAnswer,
  taskIdOfBrainBranch,
} from "@apptoria/orchestrator";
import type { Io } from "./io.js";
import { runnerPaths } from "./runner-process.js";
import { parse, UsageError } from "./task-command.js";

/**
 * `apptoria gate --hook pre-merge-commit|post-merge --tenant <t> --project <p> [--prefix <text>]
 * [--squash 0|1]`: the internal command the merge hooks call (milestone 4 design 8.4). It
 * answers from the factory's own records, read-only: no engine, no `.env`, no factory config, no
 * lease, no task lock. It writes nothing but one notice line after a hand merge (`post-merge`).
 * Exit 0 allowed, 2 refused, 1 usage or internal error.
 */

const USAGE =
  "Usage: apptoria gate --hook pre-merge-commit|post-merge --tenant <id> --project <id> [--prefix <text>] [--squash 0|1]";

const HOOKS = ["pre-merge-commit", "post-merge"] as const;
type Hook = (typeof HOOKS)[number];

const GITHEAD = /^GITHEAD_([0-9a-f]{40}|[0-9a-f]{64})$/i;
const SHA = /^([0-9a-f]{40}|[0-9a-f]{64})$/i;

type GateGit = (args: string[]) => Promise<{ exitCode: number; stdout: string }>;

/** Factory branches merged into `into` and not into `notInto`, with their tips. */
async function factoryBranches(
  run: GateGit,
  into: string,
  notInto: string,
): Promise<{ branch: string; sha: string }[]> {
  const out = await run([
    "for-each-ref",
    "--format=%(refname:short) %(objectname)",
    `--merged=${into}`,
    `--no-merged=${notInto}`,
    "refs/heads/factory/",
  ]);
  if (out.exitCode !== 0) throw new Error(`git for-each-ref failed (exit ${out.exitCode})`);
  return out.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .map((l) => {
      const space = l.lastIndexOf(" ");
      return { branch: l.slice(0, space), sha: l.slice(space + 1) };
    });
}

/** The heads a merge in progress brings in: `GITHEAD_<sha>` variables and `MERGE_HEAD`. */
async function mergeHeads(io: Io, run: GateGit, cwd: string): Promise<string[]> {
  const heads = new Set<string>();
  for (const key of Object.keys(io.env)) {
    const match = GITHEAD.exec(key);
    if (match) heads.add((match[1] as string).toLowerCase());
  }
  const path = await run(["rev-parse", "--git-path", "MERGE_HEAD"]);
  if (path.exitCode === 0 && path.stdout.trim()) {
    const file = resolve(cwd, path.stdout.trim());
    if (existsSync(file)) {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        const sha = line.trim();
        if (SHA.test(sha)) heads.add(sha.toLowerCase());
      }
    }
  }
  return [...heads];
}

function answerLine(answer: MergeGateAnswer): string {
  const id = answer.taskId ?? "A factory branch";
  const why = answer.allowed ? "cleared" : answer.summary;
  return `${id} (${answer.branch}): ${why}.`;
}

export async function gateCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    hook: { type: "string" },
    tenant: { type: "string" },
    project: { type: "string" },
    prefix: { type: "string" },
    squash: { type: "string" },
  });
  const hook = values.hook as Hook | undefined;
  if (
    positionals.length > 0 ||
    !hook ||
    !HOOKS.includes(hook) ||
    !values.tenant ||
    !values.project
  ) {
    throw new UsageError(USAGE);
  }
  const tenantId = values.tenant;
  const projectId = values.project;
  const prefix = values.prefix?.trim() || "apptoria";
  const cwd = io.cwd ?? process.cwd();
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  // Read-only commands; the hooks folder is pointed away anyway, as for all factory git.
  const noHooksDir = join(env.tempDir, "no-hooks");
  const run: GateGit = (args) => git(args, { cwd, allowFailure: true, noHooksDir });

  const current = await run(["symbolic-ref", "--short", "-q", "HEAD"]);
  const branch = current.exitCode === 0 ? current.stdout.trim() : "";
  if (!branch) return 0;
  // Only the default branch is gated.
  const defaultBranch = await defaultBranchOf(cwd, noHooksDir);
  if (branch !== defaultBranch) return 0;

  let candidates: { branch: string; sha: string }[];
  if (hook === "pre-merge-commit") {
    const found = new Map<string, string>();
    for (const head of await mergeHeads(io, run, cwd)) {
      for (const b of await factoryBranches(run, head, "HEAD")) found.set(b.branch, b.sha);
    }
    candidates = [...found].map(([b, sha]) => ({ branch: b, sha }));
  } else {
    if (values.squash === "1") return 0;
    const orig = await run(["rev-parse", "--verify", "--quiet", "ORIG_HEAD"]);
    if (orig.exitCode !== 0) return 0;
    candidates = await factoryBranches(run, "HEAD", "ORIG_HEAD");
  }
  // An ordinary merge of the Operator's own branch never opens the factory's records.
  if (candidates.length === 0) return 0;

  const store = new SqliteTaskStore({ path: env.dbPath, readOnly: true });
  const answers: MergeGateAnswer[] = [];
  try {
    const runLog = new FsRunLog({ runsDir: env.runsDir });
    for (const c of candidates) {
      answers.push(
        await evaluateMergeGate(
          { store, runLog },
          { tenantId, projectId, branch: c.branch, headSha: c.sha },
        ),
      );
    }
  } finally {
    await store.close();
  }
  const refused = answers.filter(
    (a): a is Extract<MergeGateAnswer, { allowed: false }> => !a.allowed,
  );
  if (refused.length === 0) return 0;

  if (hook === "pre-merge-commit") {
    io.err("ApptorIA risk gate: this merge is refused.");
    for (const a of refused) {
      io.err(`  ${answerLine(a)}`);
      for (const reason of a.reasons) io.err(`    ${reason}`);
      if (a.taskId && taskIdOfBrainBranch(a.branch) !== undefined) {
        io.err(`  Show it:      ${prefix} brain show ${a.taskId}`);
      } else if (a.taskId && (a.why === "not_cleared" || a.why === "not_classified")) {
        io.err(`  Review it:    ${prefix} review ${a.taskId}`);
        io.err(`  Approve it:   ${prefix} approve ${a.taskId}   (the factory merges it for you)`);
      }
    }
    io.err("Run now:  git merge --abort");
    io.err('Completing this merge with "git commit" or using --no-verify overrides the risk gate.');
    return 2;
  }

  const notifier = new FileNotifier(runnerPaths(env).notices);
  io.err("ApptorIA risk gate: this merge brought in changes without a passing risk gate.");
  for (const a of refused) {
    io.err(`  ${answerLine(a)}`);
    for (const reason of a.reasons) io.err(`    ${reason}`);
    if (a.taskId && taskIdOfBrainBranch(a.branch) !== undefined) {
      io.err(`  Show it: ${prefix} brain show ${a.taskId}`);
    } else if (a.taskId && (a.why === "not_cleared" || a.why === "not_classified")) {
      io.err(`  To keep it and record your approval: ${prefix} approve ${a.taskId}`);
    }
    await notifier.notify({
      taskId: a.taskId ?? a.branch,
      level: "warn",
      message: `${a.taskId ?? a.branch} was merged into ${defaultBranch} by hand without a passing risk gate`,
    });
  }
  io.err("To undo now: git reset --hard ORIG_HEAD");
  return 0;
}
