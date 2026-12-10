import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  FsRunLog,
  SqliteCostLedger,
  SqliteFileClaimStore,
  SqlitePreviewStore,
  SqliteRunnerRegistry,
  SqliteTaskStore,
} from "@apptoria/adapters";
import {
  BrainProposalSchema,
  CostSummarySchema,
  checkEngineAssignments,
  FAILURE_CLASSES,
  type FailureClass,
  FailureRecordSchema,
  LearningSchema,
  learningSettings,
  loadRuntimeEnv,
  MACHINES,
  MergeDecisionSchema,
  type OperatorAcceptedFinding,
  type PreviewRow,
  previewSettings,
  type Review,
  ReviewerKindSchema,
  ReviewSchema,
  RiskGateCheckSchema,
  RiskSchema,
  RunEventSchema,
  type RunLog,
  RunStateSchema,
  type RuntimeEnv,
  readOperatorAccepted,
  syncSettings,
  type TaskRecord,
  type TaskRef,
  turnSettings,
  type Verdict,
  VerdictSchema,
} from "@apptoria/core";
import {
  dailyCapWithSource,
  FAILURES_FILE,
  RUN_PATHS,
  readMetas,
  riskSettings,
} from "@apptoria/orchestrator";
import { acceptCommand } from "./accept-command.js";
import { answerCommand } from "./answer-command.js";
import { backupCommand, lastBackupLine } from "./backup-command.js";
import { brainCommand, kindCounts, renderBrainWaiting, waitingRows } from "./brain-command.js";
import { describeEngines } from "./compose.js";
import { capLine, costCommand, spentToday } from "./cost-command.js";
import { approveCommand, rejectCommand } from "./decision-command.js";
import { doctorCommand, learningLines, turnSwitchLines } from "./doctor.js";
import { apiKeyLines, engineReport, providersInUse } from "./engine-report.js";
import { failuresCommand, newDefectCount } from "./failures-command.js";
import { gateCommand } from "./gate-command.js";
import { commandPrefix, nextStepHints, readRiskMark } from "./hints.js";
import { hooksCommand } from "./hooks-command.js";
import { defaultIo, type Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { newCommand } from "./new-command.js";
import { planCommand } from "./plan-command.js";
import { previewCommand } from "./preview-command.js";
import {
  feedbackLine,
  feedbackState,
  isServed,
  plannedPreviewsLine,
  previewModeText,
  previewStatusLines,
} from "./preview-view.js";
import { pruneCommand } from "./prune-command.js";
import { projectsCommand, publishCommand } from "./publish-command.js";
import { reviewCommand } from "./review-command.js";
import { runnerCommand } from "./runner-command.js";
import { buildId, isRunnerDead, VERSION } from "./runner-process.js";
import {
  liveNote,
  mergeDenied,
  type RunnerBoard,
  renderRunnerLine,
  renderStatus,
  renderTaskDetail,
  type StatusDetails,
} from "./status.js";
import {
  cancelCommand,
  parse,
  requireTaskId,
  resumeCommand,
  taskCommand,
  UsageError,
} from "./task-command.js";
import { turnCommand } from "./turn-command.js";
import {
  readClaimFileEntries,
  readSyncRecords,
  readTurnStart,
  turnDetailLines,
  waitingTurns,
} from "./turn-view.js";
import { workerCommand } from "./worker-command.js";

export { apiKeyLine, apiKeyLines, providersInUse } from "./engine-report.js";
export type { Io } from "./io.js";

const HELP = `Usage: corepack pnpm apptoria <command> [options]
(from the ApptorIA folder; pnpm apptoria with pnpm on the path, or apptoria when linked;
the old name factory still works for now)

Commands:
  task "<text>" --repo <path>   Create a task for a product repo and run it
      --kind feature|bugfix|chore|new_project   Task kind (default: from the text)
      --lang es|en                              Requester language (default: from the text)
      --project <id>                            Project id (default: the repo folder name)
      --budget <usd>                            Spend cap for the task (default from the config)
      --no-input                                Never prompt: park at questions or plan review
      --queue                                   Hand it to the runner, even when it is not running
      --foreground                              Run it in this terminal, even when a runner runs
      --priority low|normal|urgent              Order in the runner's queue (default normal)
      --no-auto-merge                           Never merge it on its own, even when low risk
      --previews auto|off|per_milestone|every_n_tasks|daily|on_demand
                                                When to make a local preview (default: the
                                                product's brain/factory.json, else auto: for a
                                                task that changes UI, after every second part
                                                of the plan and after the last one)
      --every <n>                               With every_n_tasks: preview every nth task
  resume T-NNNN                 Continue a task (answer questions, review the plan, retry)
      --instructions "<text>"                   Extra instructions for a blocked task (optional)
      --instructions-file <path>                The same, read from a text file
      --force                                   Retry after the same non-retryable failure twice
      --no-input                                Never prompt
      --foreground                              Run it here, even when a runner runs
      --add-budget <usd>                        Raise the task budget first (a budget block)
      --reduce-scope "<text>"                   Make the approved plan of a blocked task smaller
                                                first: parts not built are dropped or shrunk,
                                                built parts stay; no new plan approval
  answer T-NNNN                 Show the questions of a parked task and how to answer them
      --template <file.json>                    Write an answers file: one "answer" field per question
                                                (an option letter, empty for the recommended one,
                                                or your own words)
      --answers <file.json>                     Submit the edited file, then continue the run
      --no-run                                  Only record the answers
      --foreground                              Continue here, even when a runner runs
  plan T-NNNN                   Review the plan of a parked task without prompting
      --show                                    Print the plan and why it needs approval
      --approve                                 Approve it, then continue the run
      --refine "<comments>"                     Send it back to analysis with comments
      --refine-file <path>                      The same, comments read from a text file
      --foreground                              Continue here, even when a runner runs
  review T-NNNN                 Show an approved change waiting for you: goal, branch, changed
                                files, review rounds, verdicts, risk, spend, and the decision
                                commands
      --diff                                    Also print the full patch
      --json                                    Machine-readable output
  approve T-NNNN                Merge the reviewed change into the product's local default branch
                                at any risk level (a merge commit; nothing is pushed), then
                                finish the task; when the default branch moved, the change is
                                synced first and merges under your approval when the tests pass
                                and the risk is not higher
      --comments "<text>"                       A note recorded with your decision (optional)
      --comments-file <path>                    The same, read from a text file
  reject T-NNNN                 Send the reviewed change back to the builder; one change per
                                paragraph of your comments, then a fresh review
      --comments "<text>"                       What to change (this or --comments-file is required)
      --comments-file <path>                    The same, read from a text file
      --foreground                              Continue here, even when a runner runs
  accept T-NNNN [<id>...]       Accept review findings of the latest round as they are, with a
                                reason: they are closed for the rest of the task, the approver may
                                not ask for them again, and a blocked task whose requested changes
                                are all accepted moves on with no new review. Without ids, list
                                the findings. A critical security finding cannot be accepted
      --reason "<text>"                         Why the findings are fine (required with ids)
      --reason-file <path>                      The same, read from a text file
      --foreground                              Continue here, even when a runner runs
  preview [T-NNNN]              Local previews: every preview, or those of one task with the
                                note to test and the feedback (served by the background runner
                                on localhost; the browser opens only with --open)
      --open Pn                                 Open it in the browser; a stopped one starts again
      --no-browser                              With --open: print the URL only
      --stop [Pn]                               Stop one preview, or every running one of the task
      --now                                     Make a preview of the newest verified commit
      --feedback "<text>"                       A comment on the newest preview; it goes into the
                                                analysis when the next increment is verified
      --feedback-file <path>                    The same, read from a text file
      --on Pn                                   With --feedback: comment on this preview
      --json                                    Machine-readable output
  cancel T-NNNN                 Cancel a task (a running one is stopped first); its worktree goes
                                away, a branch with commits stays; tasks that waited for its files start
  turn [T-NNNN]                 File turns: the tasks of a product that wait for files another task
                                holds (they use no slot and spend nothing), or one task's place in
                                line and its expected files
      --skip                                    Start the waiting task now, before its turn (only
                                                you can); a collision is settled when the second
                                                of the two merges
      --foreground                              With --skip: run it here, even when a runner runs
      --json                                    Machine-readable output
  status [T-NNNN]               Show the runner, every task and its state, and what waits for
                                you; or the details of one task
  cost [T-NNNN]                 Show spend: today, 7 days, month, all time, top tasks; or one task
      --by task|project|machine|provider|model|day|month   Group the spend
      --period today|week|month|all             Time range for --by (default all)
      --since <date>, --until <date>            Time range by dates (YYYY-MM-DD, both inclusive)
      --project <id>                            Only one project
      --json                                    Machine-readable output
      --rebuild                                 Rescan the run folders into the spend ledger
  backup                        Back up the database, the run folders, and every product repo
                                (git bundles) into <home>/backups; copied to APPTORIA_BACKUP_DIR
      --to <dir>                                Copy it to this folder instead (it must exist)
      --no-mirror                               Keep it local only
      --list                                    List the local backups
      --verify <id>                             Check a backup's files against their hashes
  backup restore <id|path>      Restore a backup into a new folder (never in place)
      --into <empty folder>                     Where to restore (required)
      --keep-locations                          Keep the products' original paths
  prune <T-first> <T-last>      Remove the records of finished tasks in an id range (rows, run
                                folders, leftover worktrees in the factory folder); lists them only
      --yes                                     Remove them, after a backup (refused while the
                                                runner runs or a task is not done or cancelled)
  new <project>                 Start a new product repo from a stack profile's template brain:
                                one commit, registered, merge hooks; no model, no app code
      --stack <profile>                         The stack profile (default web)
      --name "<display name>"                   The product name in its files (default the id)
      --lang es|en                              The app's interface language (default en)
      --dir <path>                              Where to create it (default <home>/projects/<project>)
      --list-stacks                             List the stack profiles
  brain list [<project>]        Brain entries that wait for you (decisions, lessons, glossary terms,
                                conventions the learning step proposed), by product and task
      --all                                     Also the applied, rejected, duplicate, and reverted ones
      --json                                    Machine-readable output
      --rebuild                                 Rescan the run folders into the index first
  brain show T-NNNN [E...]      The learning outcome and each entry: status, level, evidence, and
                                the file as it would be written (or as it was applied) (--json)
  brain approve T-NNNN [E...]   Apply the waiting entries to the product's brain: one commit on a
                                short-lived branch, a merge commit; nothing is pushed
      --comments "<text>"                       A note recorded with your decision (optional)
      --comments-file <path>                    The same, read from a text file
  brain apply T-NNNN [E...]     The same for entries that could have applied on their own (lessons
                                and glossary terms held back by a switch or a refusal)
  brain reject T-NNNN [E...]    Reject waiting entries; no git (--comments or --comments-file required)
  brain revert T-NNNN [E...]    Undo applied entries with a new commit (a lesson is retired, a
                                decision withdrawn, an appended line removed); never deletes a file
  brain learn T-NNNN            Run the learning step again for a done task whose step failed or
                                was skipped, in this terminal
      --add-budget <usd>                        Raise the task budget first
  brain promote <path>          Show a factory-wide lesson of the learned folder and how to move it
                                into the tracked brain through a pull request; writes nothing
  failures                      Failure records by signature: defects (the factory's own bugs) by
                                default; nothing is sent anywhere
      --class defect|guidance|environment|none|all   Which class (default defect)
      --project <id>, --since <YYYY-MM-DD>      Narrow the records
      --json                                    Machine-readable output
      --report                                  Write the defects to <home>/reports/defects-<date>.md
      --rebuild                                 Rescan the run folders into the index first
  projects                      List the products: location, remote, last publication (--json)
  publish <project>             Deliver the product to its git remote: one commit of the default
                                branch's files without brain/, authored by you, after a check and
                                a confirmation; never forced, never the local history
      --remote <name>                           The remote (default origin)
      --url <url>                               Add the remote first (an empty repository you made)
      --message <text>                          The delivery message (default Release <date>)
      --tag <name>                              Also tag the delivery on the remote
      --dry-run                                 Show the delivery; push nothing
      --yes                                     Do not ask (required without a terminal)
  runner start                  Start the background runner (it keeps running when the terminal closes)
      --foreground                              Run the runner in this terminal instead
      --once                                    Exit when nothing is left to run
      --slots <n>                               Tasks at once (default limits.maxConcurrentTasks)
  runner stop                   Stop the runner after the current steps
      --now                                     Stop at once; the steps in flight run again later
      --wait <seconds>                          How long to wait for it (default 600)
  runner status                 Show the runner, its running tasks, and the queue (--json)
  runner logs                   Show the runner log (--task T-NNNN, --notices, --lines <n>, --follow)
  runner restart                Stop, then start the runner (after updating the factory)
  runner autostart --print      Print how to start the runner at logon; installs nothing
  hooks status [<project>]      Show the merge hooks of each product repo (they refuse a hand
                                merge of a factory branch that has no passing risk gate)
  hooks install [<project> | --all]   Install or update them (--print: write nothing, show the
                                scripts and the line for a product's own hook manager)
  hooks remove [<project> | --all]    Remove them (only the factory's own files)
  config                        Show the provider and model per machine, budgets, and limits
  doctor                        Check keys, engines, git, and screenshots without calling a model
  help                          Show this help

When a runner is running, task, resume, answer, plan, approve, and reject hand the run to it
and return at once; --foreground keeps it in this terminal. A human wait is always handled here.
After the approval, a low-risk change that is up to date with the default branch is merged into
the local default branch on its own (never pushed); anything else waits for review and approve.
When the default branch moved, the change is synced with it first (at most 3 times per task).
Tasks of one product whose plans name the same files take turns (apptoria turn).

Exit codes for task, resume, answer, plan, and reject: 0 handed to the runner, parked, or
ready for review, 2 blocked, 3 cancelled. approve: 0 merged or syncing, 2 refused (the task is unchanged). accept: 0 recorded or listed, 2 refused (nothing written). turn: 2 refused (the task does not wait). backup: 0 complete, 2 partial or
the off-machine copy failed (the local backup stands), 1 failed. publish: 0 pushed, up to date,
or dry run, 2 the remote refused, 1 a check failed. cancel: 1 the running task did not stop within 30 seconds. prune: 2 refused (nothing removed) or a
file could not be removed, 1 the backup failed (nothing removed). doctor: 0 ready for a real run, 1 not ready. runner status: 0 running, 4 not
running. runner stop: 1 still running after the wait. preview: 2 refused (no runner, previews off,
removed, did not start, a finished task). hooks install: 2 a product could not be protected. new: 1 an unknown stack profile. brain approve,
apply, and revert: 0 applied or nothing to do, 2 refused (nothing changed). brain learn: 2 refused (no
budget, the daily cap) or the step failed. Other commands: 0 success.
Any command: 1 usage or internal error.

Environment:
  APPTORIA_HOME          Factory data folder (default .apptoria in this install)
  APPTORIA_DB_PATH       SQLite database (default <home>/factory.db)
  APPTORIA_PROJECTS_DIR  Product workspace (default <home>/projects)
  APPTORIA_TENANT_ID     Tenant for new tasks (default local)
  APPTORIA_OPERATOR      Recorded as requestedBy (default operator)
  APPTORIA_CONFIG        Path to a compiled factory config module
  APPTORIA_BRAIN_DIR     Factory brain folder (default the brain/ folder of this install)
  APPTORIA_AGENT_RUNNER  Unset: each machine uses the provider in the config. anthropic forces
                         every machine onto that engine (claude is an alias); fake runs a
                         key-free dry run
  APPTORIA_FAKE_SCRIPT   Script for the fake runner (see examples/fake-run)
  APPTORIA_FAKE_FALLTHROUGH  1: scripted steps first, the real engine after (see
                         examples/fake-run/planted-flaw)
  APPTORIA_DAILY_BUDGET_USD  Factory spend cap per local day, over limits.dailyBudgetUsd
                         (0 or off: no cap)
  APPTORIA_AUTO_MERGE    off (or 0, false): no automatic merge in this session; every change
                         waits for approve
  APPTORIA_LEARNING      off (or 0, false): no learning step in this session; tasks end done
                         with "learning is off"
  APPTORIA_PREVIEWS      off (or 0, false): no preview is recorded or started in this session
  APPTORIA_NOTIFICATIONS  off (or 0, false): no desktop notification from the runner (a toast
                         on Windows when a task waits for you, is blocked, or is done)
  APPTORIA_TURNS         off (or 0, false): no file turns in this session; every approved plan
                         builds at once
  APPTORIA_SYNC          off (or 0, false): no sync in this session; a change whose default
                         branch moved waits for approve
  APPTORIA_BACKUP_DIR    Off-machine folder every backup is copied to (it must exist)
  APPTORIA_BROWSER_CHANNEL   Browser for UI screenshots, for example chrome or msedge
                         (default: Chrome, then Edge, then a Chromium under <home>/browsers)

One key variable per provider in use (environment or .env in this folder):
  ANTHROPIC_API_KEY      Claude Console API key with a spend limit (provider anthropic)
  GITHUB_TOKEN           Optional, for apptoria publish to an https://github.com/ remote only`;

async function statusDetails(runsDir: string, records: TaskRecord[]): Promise<StatusDetails> {
  const runLog = new FsRunLog({ runsDir });
  const details: StatusDetails = new Map();
  for (const { task } of records) {
    const ref = { tenantId: task.tenantId, taskId: task.id };
    const run = RunStateSchema.safeParse(
      await runLog.readJson(ref, "run.json").catch(() => undefined),
    );
    if (!run.success) continue;
    const cost = CostSummarySchema.safeParse(
      await runLog.readJson(ref, "cost.json").catch(() => undefined),
    );
    const risk = await readRiskMark(runLog, ref);
    details.set(task.id, {
      ...(cost.success ? { spentUsd: cost.data.totalUsd } : {}),
      ...(run.data.workspace ? { branch: run.data.workspace.branch } : {}),
      ...(risk ? { risk } : {}),
    });
  }
  return details;
}

/** The daily cap the live runner recorded when it started (milestone 8 item 31). */
async function runnerDailyCap(
  env: RuntimeEnv,
  runnerId: string,
): Promise<{ capUsd?: number; source: string } | undefined> {
  const registry = new SqliteRunnerRegistry({ path: env.dbPath });
  try {
    return await registry.dailyCap(env.tenantId, runnerId);
  } finally {
    await registry.close();
  }
}

/** The live runner and the live leases, for the board of `apptoria status` (design 6.3). */
async function runnerBoard(env: RuntimeEnv, store: SqliteTaskStore): Promise<RunnerBoard> {
  const registry = new SqliteRunnerRegistry({ path: env.dbPath });
  try {
    const runner = await registry.live(env.tenantId, isRunnerDead);
    return {
      ...(runner ? { runner } : {}),
      leases: await store.liveLeases(env.tenantId),
      now: new Date(),
    };
  } finally {
    await registry.close();
  }
}

/** The previews the live runner serves now (milestone 6 design 11.2). */
export async function servedPreviews(
  env: RuntimeEnv,
  liveRunnerId: string | undefined,
): Promise<PreviewRow[]> {
  if (liveRunnerId === undefined) return [];
  const previews = new SqlitePreviewStore({ path: env.dbPath });
  try {
    return (await previews.list(env.tenantId, { statuses: ["running"] })).filter((r) =>
      isServed(r, liveRunnerId),
    );
  } finally {
    await previews.close();
  }
}

/** Review round extras for the detail view: reviews of the round, the latest verdict, backlog lines. */
async function reviewDetails(
  runLog: RunLog,
  ref: TaskRef,
  round: number | undefined,
): Promise<{
  reviews: Review[];
  verdict?: Verdict;
  backlogCount: number;
  accepted: OperatorAcceptedFinding[];
}> {
  const read = (path: string) => runLog.readJson(ref, path).catch(() => undefined);
  const reviews: Review[] = [];
  let verdict: Verdict | undefined;
  if (round !== undefined) {
    for (const kind of ReviewerKindSchema.options) {
      const parsed = ReviewSchema.safeParse(await read(RUN_PATHS.review(round, kind)));
      if (parsed.success) reviews.push(parsed.data);
    }
    for (let n = round; n >= 1 && verdict === undefined; n--) {
      const parsed = VerdictSchema.safeParse(await read(RUN_PATHS.verdict(n)));
      if (parsed.success) verdict = parsed.data;
    }
  }
  const backlog = (await runLog.readText(ref, RUN_PATHS.backlog).catch(() => undefined)) ?? "";
  const backlogCount = backlog.split("\n").filter((l) => l.trim()).length;
  const accepted = await readOperatorAccepted(runLog, ref);
  return { reviews, ...(verdict ? { verdict } : {}), backlogCount, accepted };
}

/** The task's failure records by class, as recorded; undefined when the task has none. */
async function failureClassCounts(
  runLog: RunLog,
  ref: TaskRef,
): Promise<Partial<Record<FailureClass, number>> | undefined> {
  const text = (await runLog.readText(ref, FAILURES_FILE).catch(() => undefined)) ?? "";
  const counts: Partial<Record<FailureClass, number>> = {};
  let any = false;
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = FailureRecordSchema.safeParse(JSON.parse(line));
      if (!parsed.success) continue;
      counts[parsed.data.class] = (counts[parsed.data.class] ?? 0) + 1;
      any = true;
    } catch {
      // A torn line is skipped.
    }
  }
  if (!any) return undefined;
  return Object.fromEntries(FAILURE_CLASSES.map((c) => [c, counts[c] ?? 0]));
}

/** `apptoria status T-NNNN`: the detail view of one task. Spends nothing, needs no config. */
async function statusOfTask(id: string, io: Io): Promise<number> {
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const store = new SqliteTaskStore({ path: env.dbPath });
  try {
    const record = await store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    const runLog = new FsRunLog({ runsDir: env.runsDir });
    const ref = { tenantId: record.task.tenantId, taskId: id };
    const run = RunStateSchema.safeParse(
      await runLog.readJson(ref, "run.json").catch(() => undefined),
    );
    const cost = CostSummarySchema.safeParse(
      await runLog.readJson(ref, "cost.json").catch(() => undefined),
    );
    const metas = await readMetas(runLog, ref).catch(() => []);
    const eventsText = (await runLog.readText(ref, "events.jsonl").catch(() => undefined)) ?? "";
    const events = eventsText
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          const parsed = RunEventSchema.safeParse(JSON.parse(l));
          return parsed.success ? [parsed.data] : [];
        } catch {
          return [];
        }
      });
    const review = await reviewDetails(runLog, ref, run.success ? run.data.reviewRound : undefined);
    const read = (path: string) => runLog.readJson(ref, path).catch(() => undefined);
    const risk = RiskSchema.safeParse(await read(RUN_PATHS.risk));
    const gate = RiskGateCheckSchema.safeParse(await read(RUN_PATHS.riskGate));
    const decision = MergeDecisionSchema.safeParse(await read(RUN_PATHS.decision));
    const mergeGateNotice = events.findLast(
      (e) => e.type === "notice" && typeof e.data?.mergeGate === "string",
    )?.note;
    const learning = LearningSchema.safeParse(await read(RUN_PATHS.learning));
    const proposal = BrainProposalSchema.safeParse(await read(RUN_PATHS.proposal));
    const failureClasses = await failureClassCounts(runLog, ref);
    const previewStore = new SqlitePreviewStore({ path: env.dbPath });
    const previewRows = await previewStore
      .list(env.tenantId, { taskId: id })
      .finally(() => previewStore.close());
    const liveRunnerId = (await runnerBoard(env, store)).runner?.runnerId;
    const claims = new SqliteFileClaimStore({ path: env.dbPath });
    const turn = await (async () => {
      try {
        const claim = await claims.get(ref);
        return {
          ...(claim ? { claim } : {}),
          open: await claims.list(env.tenantId, { projectId: record.task.projectId }),
          blockers: claim?.status === "waiting" ? await claims.blockers(ref) : [],
        };
      } finally {
        await claims.close();
      }
    })();
    const entries = turn.claim ? undefined : await readClaimFileEntries(runLog, ref);
    const turnStart = await readTurnStart(runLog, ref);
    const config = await loadFactoryConfig(env.configPath).catch(() => undefined);
    const turnLines = turnDetailLines({
      record,
      ...(run.success ? { run: run.data } : {}),
      ...turn,
      events,
      ...(entries ? { entries } : {}),
      ...(turnStart ? { turn: turnStart } : {}),
      syncs: await readSyncRecords(runLog, ref, run.success ? run.data : undefined),
      maxSyncs: syncSettings(config ?? {}).maxPerTask,
      prefix: commandPrefix(io.env),
      now: new Date(),
    });
    const shownRows = previewRows.filter((r) => r.status !== "removed");
    const showPreviews = record.task.previews.mode !== "off" || previewRows.length > 0;
    const planned = await plannedPreviewsLine(runLog, ref, record);
    // Milestone 8 item 31: what still waits comes from the brain index, not the note.
    const brainKinds = (await waitingRows(env)).filter((r) => r.taskId === id).map((r) => r.kind);
    const brainWaiting = existsSync(env.dbPath)
      ? brainKinds.length > 0
      : proposal.success &&
        proposal.data.entries.some(
          (e) => e.status === "pending_approval" || e.status === "pending_apply",
        );
    const shown = (() => {
      const note = liveNote(record, {
        ...(turn.claim ? { turns: [{ claim: turn.claim, blockers: turn.blockers }] } : {}),
        brainWaiting: kindCounts(brainKinds),
      });
      return note === undefined ? record : { ...record, note };
    })();
    io.out(
      renderTaskDetail(
        {
          record: shown,
          ...(run.success ? { run: run.data } : {}),
          ...(cost.success ? { cost: cost.data } : {}),
          denied: mergeDenied(metas, events),
          ...review,
          leases: await store.leaseHistory(env.tenantId, id, 3),
          abandonCount: await store.abandonCount(env.tenantId, id),
          ...(risk.success ? { risk: risk.data } : {}),
          ...(gate.success ? { gate: gate.data } : {}),
          ...(decision.success ? { decision: decision.data } : {}),
          ...(mergeGateNotice ? { mergeGateNotice } : {}),
          ...(learning.success ? { learning: learning.data } : {}),
          ...(proposal.success ? { entries: proposal.data.entries } : {}),
          ...(failureClasses ? { failureClasses } : {}),
          ...(turnLines.length > 0 ? { turnLines } : {}),
          ...(showPreviews
            ? {
                previews: {
                  mode: previewModeText(record),
                  lines: previewStatusLines(shownRows, liveRunnerId),
                  feedback: feedbackLine(await feedbackState(runLog, ref)),
                  ...(planned ? { planned } : {}),
                },
              }
            : {}),
        },
        nextStepHints(
          shown,
          commandPrefix(io.env),
          gate.success ? gate.data.risk : undefined,
          brainWaiting,
        ),
      ),
    );
    return 0;
  } finally {
    await store.close();
  }
}

async function dispatch(command: string, rest: string[], io: Io): Promise<number> {
  switch (command) {
    case "help":
      io.out(HELP);
      return 0;
    case "task":
      return taskCommand(rest, io);
    case "resume":
      return resumeCommand(rest, io);
    case "cancel":
      return cancelCommand(rest, io);
    case "prune":
      return pruneCommand(rest, io);
    case "turn":
      return turnCommand(rest, io);
    case "preview":
      return previewCommand(rest, io);
    case "status": {
      const { positionals } = parse(rest, {});
      if (positionals.length > 0) {
        return statusOfTask(requireTaskId(positionals, "apptoria status [T-NNNN]"), io);
      }
      const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
      const store = new SqliteTaskStore({ path: env.dbPath });
      try {
        const records = await store.list(env.tenantId);
        const prefix = commandPrefix(io.env);
        const board = await runnerBoard(env, store);
        const claims = new SqliteFileClaimStore({ path: env.dbPath });
        try {
          board.turns = await waitingTurns(claims, env.tenantId);
        } finally {
          await claims.close();
        }
        const catalog = describeEngines(env, io);
        const report = await engineReport(env, catalog);
        const served = await servedPreviews(env, board.runner?.runnerId);
        if (board.runner) {
          board.previews = {
            running: served.length,
            max: previewSettings(report.config).maxRunning,
          };
        }
        const defects = await newDefectCount(env, new Date(Date.now() - 7 * 86_400_000));
        io.out(
          `Factory data: ${env.home}  (tenant ${env.tenantId})${defects > 0 ? `  defects: ${defects} new (${prefix} failures)` : ""}`,
        );
        io.out(renderRunnerLine(board, prefix));
        if (board.runner && board.runner.build !== buildId(io.factoryRoot)) {
          io.out(`The runner is running an older build. Restart it: ${prefix} runner restart`);
        }
        const ledger = new SqliteCostLedger({ path: env.dbPath });
        try {
          // Milestone 8 item 31: the runner's cap, or this shell's when no runner runs.
          const runnerCap = board.runner
            ? await runnerDailyCap(env, board.runner.runnerId)
            : undefined;
          io.out(
            capLine(await spentToday(ledger, env.tenantId), {
              ...(runnerCap ? { runner: runnerCap } : {}),
              runnerLive: board.runner !== undefined,
              shell: dailyCapWithSource(report.config, env),
            }),
          );
        } finally {
          await ledger.close();
        }
        io.out(await lastBackupLine(env, prefix, new Date()));
        const providers = report.config ? providersInUse(report.config) : catalog.providers();
        for (const line of apiKeyLines(providers, catalog, io)) io.out(line);
        for (const line of report.lines) io.out(line);
        // Milestone 8 item 31: brain entries that still wait, from the index, per task.
        const brainRows = await waitingRows(env);
        const details = await statusDetails(env.runsDir, records);
        for (const record of records) {
          const kinds = brainRows.filter((r) => r.taskId === record.task.id).map((r) => r.kind);
          details.set(record.task.id, {
            ...details.get(record.task.id),
            brainWaiting: kindCounts(kinds),
          });
        }
        io.out(
          renderStatus(records, details, prefix, board, (record) =>
            nextStepHints(
              record,
              prefix,
              undefined,
              record.state === "done"
                ? brainRows.some((r) => r.taskId === record.task.id)
                : undefined,
            ),
          ),
        );
        if (served.length > 0) {
          io.out("");
          io.out(`Previews running (${served.length})`);
          for (const row of served) {
            io.out(
              `  ${row.taskId}  ${row.previewId}  ${row.url ?? ""}  Run: ${prefix} preview ${row.taskId}`,
            );
          }
        }
        for (const line of renderBrainWaiting(brainRows, prefix)) io.out(line);
      } finally {
        await store.close();
      }
      return 0;
    }
    case "answer":
      return answerCommand(rest, io);
    case "plan":
      return planCommand(rest, io);
    case "review":
      return reviewCommand(rest, io);
    case "approve":
      return approveCommand(rest, io);
    case "reject":
      return rejectCommand(rest, io);
    case "accept":
      return acceptCommand(rest, io);
    case "doctor":
      return doctorCommand(rest, io);
    case "cost":
      return costCommand(rest, io);
    case "runner":
      return runnerCommand(rest, io);
    case "backup":
      return backupCommand(rest, io);
    case "publish":
      return publishCommand(rest, io);
    case "projects":
      return projectsCommand(rest, io);
    case "worker":
      return workerCommand(rest, io);
    case "hooks":
      return hooksCommand(rest, io);
    case "new":
      return newCommand(rest, io);
    case "brain":
      return brainCommand(rest, io);
    case "failures":
      return failuresCommand(rest, io);
    case "gate":
      // Internal: called by the merge hooks, not listed in the help.
      return gateCommand(rest, io);
    case "config": {
      const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
      const config = await loadFactoryConfig(env.configPath);
      for (const machine of MACHINES) {
        const m = config.machines[machine];
        const fallback = m.fallback ? ` (fallback ${m.fallback.provider}/${m.fallback.model})` : "";
        io.out(`${machine.padEnd(18)} ${m.provider}/${m.model}${fallback}  max $${m.maxBudgetUsd}`);
      }
      io.out(`limits: ${JSON.stringify(config.limits)}`);
      const risk = riskSettings(config);
      const why = env.autoMergeOff ? " (off in this session: APPTORIA_AUTO_MERGE)" : "";
      io.out(
        `risk: autoMerge ${risk.autoMerge}${why}, installHook ${risk.installHook}, skipModelWhenRulesHigh ${risk.skipModelWhenRulesHigh}, maxPatchChars ${risk.maxPatchChars}, mediumLines ${risk.mediumLines}, mediumFiles ${risk.mediumFiles}, boundedMediumAutoMerge ${risk.boundedMediumAutoMerge}`,
      );
      const learning = learningSettings(config);
      io.out(`learning: ${JSON.stringify(learning)}`);
      for (const line of learningLines(env, config)) io.out(line);
      const previews = previewSettings(config);
      const previewsWhy = env.previewsOff ? " (off in this session: APPTORIA_PREVIEWS)" : "";
      io.out(`previews: ${JSON.stringify(previews)}${previewsWhy}`);
      io.out(
        `turns: ${JSON.stringify(turnSettings(config))}${env.turnsOff ? " (off in this session: APPTORIA_TURNS)" : ""}`,
      );
      io.out(
        `sync: ${JSON.stringify(syncSettings(config))}${env.syncOff ? " (off in this session: APPTORIA_SYNC)" : ""}`,
      );
      for (const line of turnSwitchLines(env, config)) io.out(line);
      const desktop = config.notifications?.desktop ?? true;
      io.out(
        `desktop notifications: ${desktop && !env.notificationsOff ? "on (a toast on Windows, sent by the runner)" : "off"}${desktop && env.notificationsOff ? " (off in this session: APPTORIA_NOTIFICATIONS)" : ""}`,
      );
      const note = config.machines.previewNote;
      io.out(`preview note: ${note.provider}/${note.model}, max $${note.maxBudgetUsd} per note`);
      const writer = config.machines.brainWriter;
      io.out(
        `brain writer: ${writer.provider}/${writer.model}, max $${writer.maxBudgetUsd} per run`,
      );
      for (const problem of checkEngineAssignments(config, describeEngines(env, io))) {
        io.out(`Engine problem: ${problem}`);
      }
      return 0;
    }
    default:
      io.err(`Unknown command: ${command}\n\n${HELP}`);
      return 1;
  }
}

/** Runs the CLI and returns the exit code. */
export async function run(argv: string[], io: Io = defaultIo): Promise<number> {
  const command = argv[0];
  if (command === undefined || command.startsWith("-")) {
    const { values } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: false,
      options: { version: { type: "boolean" }, help: { type: "boolean", short: "h" } },
    });
    if (values.version) {
      io.out(VERSION);
      return 0;
    }
    io.out(HELP);
    return 0;
  }
  const rest = argv.slice(1);
  if (rest.includes("--help") || rest.includes("-h")) {
    io.out(HELP);
    return 0;
  }
  try {
    return await dispatch(command, rest, io);
  } catch (error) {
    io.err(error instanceof UsageError ? error.message : `Error: ${(error as Error).message}`);
    return 1;
  }
}
