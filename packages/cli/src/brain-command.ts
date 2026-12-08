import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  FileBrainReader,
  FsRunLog,
  LocalGitProjectHost,
  SqliteBrainEntryIndex,
  SqliteProjectRegistry,
  SqliteTaskStore,
} from "@apptoria/adapters";
import {
  type BrainEntryRow,
  type BrainProposal,
  BrainProposalSchema,
  brainPromoteCommands,
  conventionLine,
  type EntryKind,
  glossaryLine,
  isLessonPath,
  type Learning,
  LearningInputSchema,
  LearningSchema,
  learningSettings,
  loadRuntimeEnv,
  materializeEntries,
  type Project,
  type ProposedEntry,
  type RuntimeEnv,
  type TaskRef,
  WAITING_ENTRY_STATUSES,
} from "@apptoria/core";
import { evidenceNotes, LearnRefusedError, RUN_PATHS } from "@apptoria/orchestrator";
import { defaultFactoryBrainDir } from "./compose.js";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { EXIT, parse, readUserFile, requireTaskId, setup, UsageError } from "./task-command.js";

/**
 * `apptoria brain list|show|approve|apply|reject|revert|learn|promote` (milestone 5 design
 * section 11): what the learning step proposed, and the Operator's commands for it. `list`,
 * `show`, and `promote` read only; `approve`, `apply`, `reject`, `revert`, and `learn` take the
 * task lock. Nothing is ever pushed.
 */

const USAGE = `Usage: apptoria brain list [<project>] [--all] [--json] [--rebuild]
       apptoria brain show T-NNNN [E...] [--json]
       apptoria brain approve T-NNNN [E...] [--comments "<text>" | --comments-file <path>]
       apptoria brain apply T-NNNN
       apptoria brain reject T-NNNN [E...] --comments "<text>" | --comments-file <path>
       apptoria brain revert T-NNNN [E...] [--comments "<text>"]
       apptoria brain learn T-NNNN [--add-budget <usd>]
       apptoria brain promote <brain/lessons/name.md>`;

const ENTRY_ID = /^E\d+$/;

const KIND_WORDS: Record<EntryKind, [string, string]> = {
  decision: ["decision", "decisions"],
  lesson: ["lesson", "lessons"],
  glossary_term: ["glossary term", "glossary terms"],
  convention: ["convention", "conventions"],
};
const KIND_ORDER: EntryKind[] = ["decision", "convention", "lesson", "glossary_term"];

/** `1 decision, 2 lessons`, in a fixed order. */
export function kindCounts(kinds: readonly EntryKind[]): string {
  const parts: string[] = [];
  for (const kind of KIND_ORDER) {
    const n = kinds.filter((k) => k === kind).length;
    if (n === 0) continue;
    const [one, many] = KIND_WORDS[kind];
    parts.push(`${n} ${n === 1 ? one : many}`);
  }
  return parts.join(", ");
}

/** The task id and the entry ids of `T-NNNN [E...]`. */
function taskAndEntries(positionals: string[], usage: string): { id: string; entryIds?: string[] } {
  const id = requireTaskId(positionals.slice(0, 1), usage);
  const rest = positionals.slice(1);
  for (const e of rest) {
    if (!ENTRY_ID.test(e)) throw new UsageError(`Not an entry id: ${e} (E1, E2, ...)\n${usage}`);
  }
  return rest.length > 0 ? { id, entryIds: rest } : { id };
}

async function commentsFrom(values: {
  comments?: string | boolean | undefined;
  "comments-file"?: string | boolean | undefined;
}): Promise<string | undefined> {
  const file = values["comments-file"];
  if (typeof file !== "string") {
    return typeof values.comments === "string" ? values.comments.trim() : undefined;
  }
  if (values.comments !== undefined) {
    throw new UsageError("Use --comments or --comments-file, not both");
  }
  return (await readUserFile(file)).trim();
}

const COMMENT_OPTIONS = {
  comments: { type: "string" },
  "comments-file": { type: "string" },
} as const;

/** The index row of a proposed entry (the same fields `writeProposal` keeps). */
export function entryRow(proposal: BrainProposal, entry: ProposedEntry, at: string): BrainEntryRow {
  return {
    tenantId: proposal.tenantId,
    taskId: proposal.taskId,
    entryId: entry.id,
    projectId: proposal.projectId,
    layer: entry.layer,
    kind: entry.kind,
    level: entry.level,
    status: entry.status,
    title: entry.title,
    ...(entry.applied ? { path: entry.applied.path } : {}),
    updatedAt: entry.applied?.at ?? at,
  };
}

async function readProposalOf(runLog: FsRunLog, ref: TaskRef): Promise<BrainProposal | undefined> {
  const parsed = BrainProposalSchema.safeParse(
    await runLog.readJson(ref, RUN_PATHS.proposal).catch(() => undefined),
  );
  return parsed.success ? parsed.data : undefined;
}

async function readLearningOf(runLog: FsRunLog, ref: TaskRef): Promise<Learning | undefined> {
  const parsed = LearningSchema.safeParse(
    await runLog.readJson(ref, RUN_PATHS.learning).catch(() => undefined),
  );
  return parsed.success ? parsed.data : undefined;
}

/** Rescans every task's `proposal.json` into the entry index. Returns the rows written. */
export async function rebuildBrainIndex(
  env: RuntimeEnv,
  index: SqliteBrainEntryIndex,
): Promise<number> {
  const store = new SqliteTaskStore({ path: env.dbPath });
  const runLog = new FsRunLog({ runsDir: env.runsDir });
  try {
    let count = 0;
    const at = new Date().toISOString();
    for (const { task } of await store.list(env.tenantId)) {
      const proposal = await readProposalOf(runLog, { tenantId: task.tenantId, taskId: task.id });
      if (!proposal || proposal.entries.length === 0) continue;
      await index.upsert(proposal.entries.map((e) => entryRow(proposal, e, at)));
      count += proposal.entries.length;
    }
    return count;
  } finally {
    await store.close();
  }
}

/** Entries waiting for the Operator, from the index; [] when the index cannot be read. */
export async function waitingRows(env: RuntimeEnv, projectId?: string): Promise<BrainEntryRow[]> {
  if (!existsSync(env.dbPath)) return [];
  const index = new SqliteBrainEntryIndex({ path: env.dbPath });
  try {
    return await index.list(env.tenantId, {
      ...(projectId !== undefined ? { projectId } : {}),
      statuses: [...WAITING_ENTRY_STATUSES],
    });
  } catch {
    return [];
  } finally {
    await index.close();
  }
}

/** Waiting rows grouped by task, in index order. */
function byTask(rows: readonly BrainEntryRow[]): Map<string, BrainEntryRow[]> {
  const out = new Map<string, BrainEntryRow[]>();
  for (const row of rows) {
    const list = out.get(row.taskId) ?? [];
    list.push(row);
    out.set(row.taskId, list);
  }
  return out;
}

/**
 * The `Brain entries waiting for you` block of `apptoria status` (design section 11): one line
 * per task with the counts by kind and the `show` command. Empty when nothing waits.
 */
export function renderBrainWaiting(rows: readonly BrainEntryRow[], prefix: string): string[] {
  const tasks = byTask(rows);
  if (tasks.size === 0) return [];
  const lines = ["", `Brain entries waiting for you (${tasks.size})`];
  for (const [taskId, list] of tasks) {
    const project = list[0]?.projectId ?? "";
    const counts = kindCounts(list.map((r) => r.kind));
    lines.push(`  ${taskId}  ${project}  ${counts}  Run: ${prefix} brain show ${taskId}`);
  }
  return lines;
}

/** The line `apptoria task` prints when the product has entries waiting (design section 11). */
export function waitingForTaskLine(
  rows: readonly BrainEntryRow[],
  projectId: string,
  prefix: string,
): string | undefined {
  const n = rows.filter((r) => r.projectId === projectId).length;
  if (n === 0) return undefined;
  const what = n === 1 ? "1 brain entry" : `${n} brain entries`;
  return `${what} of ${projectId} ${n === 1 ? "waits" : "wait"} for your approval; this task will not see ${n === 1 ? "it" : "them"}: ${prefix} brain list ${projectId}`;
}

async function listCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    all: { type: "boolean" },
    json: { type: "boolean" },
    rebuild: { type: "boolean" },
  });
  if (positionals.length > 1) throw new UsageError(USAGE);
  const projectId = positionals[0];
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const prefix = commandPrefix(io.env);
  const index = new SqliteBrainEntryIndex({ path: env.dbPath });
  try {
    if (values.rebuild) {
      const n = await rebuildBrainIndex(env, index);
      if (!values.json) io.out(`Rebuilt the brain entry index from the run folders: ${n} entries.`);
    }
    const rows = await index.list(env.tenantId, {
      ...(projectId !== undefined ? { projectId } : {}),
      ...(values.all ? {} : { statuses: [...WAITING_ENTRY_STATUSES] }),
    });
    if (values.json) {
      io.out(JSON.stringify(rows, null, 2));
      return 0;
    }
    if (rows.length === 0) {
      const where = projectId ? ` of ${projectId}` : "";
      io.out(values.all ? `No brain entries${where}.` : `No brain entries${where} wait for you.`);
      return 0;
    }
    let project: string | undefined;
    for (const [taskId, list] of byTask(rows)) {
      const first = list[0] as BrainEntryRow;
      if (first.projectId !== project) {
        project = first.projectId;
        io.out(project);
      }
      io.out(`  ${taskId}`);
      for (const r of list) {
        const path = r.path ? `  ${r.path}` : "";
        io.out(`    ${r.entryId}  ${r.kind}  ${r.layer}  ${r.status}  ${r.title}${path}`);
      }
    }
    if (!values.all) {
      io.out(
        `Read one: ${prefix} brain show T-NNNN; then ${prefix} brain approve T-NNNN or ${prefix} brain reject T-NNNN --comments "<why>"`,
      );
    }
    return 0;
  } finally {
    await index.close();
  }
}

/** What `brain show` prints for one entry's file: the path and the text, or why there is none. */
type EntryFile = { path?: string; text?: string; note?: string };

const localDate = (date: Date) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/**
 * The files the waiting entries would write against the brain as it is now (the product's
 * folder and the factory layer), by entry id. A preview only: applying renders them again
 * against the default branch tip.
 */
async function previewWaiting(input: {
  env: RuntimeEnv;
  project: Project | undefined;
  proposal: BrainProposal;
  entries: ProposedEntry[];
  runLog: FsRunLog;
  ref: TaskRef;
}): Promise<Map<string, EntryFile>> {
  const out = new Map<string, EntryFile>();
  if (input.entries.length === 0) return out;
  const factoryBrainDir = input.env.factoryBrainDir ?? defaultFactoryBrainDir();
  const config = await loadFactoryConfig(input.env.configPath).catch(() => undefined);
  const settings = learningSettings(config);
  const reader = new FileBrainReader();
  const existing = await reader
    .entries({
      factoryBrainDir,
      projectRoot: input.project?.location ?? join(input.env.home, "missing-project"),
      factoryLearnedDir: join(input.env.home, "learned", "brain"),
    })
    .catch(() => []);
  const learningInput = LearningInputSchema.safeParse(
    await input.runLog.readJson(input.ref, RUN_PATHS.learningInput).catch(() => undefined),
  );
  const materialized = materializeEntries(input.entries, existing, {
    taskId: input.proposal.taskId,
    date: localDate(new Date()),
    maxActiveLessons: settings.maxActiveLessons,
    actor: "operator",
    ...(learningInput.success
      ? { evidenceNotes: evidenceNotes(input.entries, learningInput.data) }
      : {}),
  });
  for (const entry of input.entries) {
    const result = materialized.results[entry.id];
    if (!result) continue;
    if (result.status === "stale") {
      out.set(entry.id, { note: `It would not be applied: ${result.note}` });
      continue;
    }
    if (result.status !== "write") {
      out.set(entry.id, {
        path: result.path,
        note: `It would not be written again: ${result.note}`,
      });
      continue;
    }
    if (entry.kind === "glossary_term" || entry.kind === "convention") {
      const line =
        entry.kind === "glossary_term"
          ? glossaryLine(entry)
          : conventionLine(entry.statement, input.proposal.taskId);
      out.set(entry.id, { path: result.path, text: line, note: "One line appended" });
      continue;
    }
    const file = materialized.files.find((f) => f.path === result.path && f.layer === entry.layer);
    out.set(entry.id, { path: result.path, ...(file ? { text: file.text } : {}) });
  }
  return out;
}

/** The file of an applied entry as it was applied, and whether it changed since. */
async function appliedFile(input: {
  env: RuntimeEnv;
  host: LocalGitProjectHost;
  project: Project | undefined;
  entry: ProposedEntry;
}): Promise<EntryFile> {
  const applied = input.entry.applied;
  if (!applied) return {};
  if (input.entry.layer !== "project") {
    const file = join(input.env.home, "learned", ...applied.path.split("/"));
    if (!existsSync(file)) {
      return { path: applied.path, note: "No longer in the learned folder (reverted or moved)" };
    }
    return { path: applied.path, text: await readFile(file, "utf8") };
  }
  if (!input.project || !applied.mergeSha) return { path: applied.path };
  try {
    const at = await input.host.readFileAt(input.project, applied.mergeSha, applied.path);
    const { headSha } = await input.host.inspect(input.project);
    const now = await input.host.readFileAt(input.project, headSha, applied.path);
    const note =
      now === undefined
        ? "The file is no longer on the default branch"
        : at !== undefined && now !== at
          ? "The file changed on the default branch since it was applied"
          : undefined;
    const append = input.entry.kind === "glossary_term" || input.entry.kind === "convention";
    return {
      path: applied.path,
      ...(at !== undefined && !append ? { text: at } : {}),
      ...(note !== undefined ? { note } : {}),
    };
  } catch (error) {
    return { path: applied.path, note: `Cannot read it: ${(error as Error).message}` };
  }
}

async function showCommand(argv: string[], io: Io): Promise<number> {
  const usage = "apptoria brain show T-NNNN [E...] [--json]";
  const { values, positionals } = parse(argv, { json: { type: "boolean" } });
  const { id, entryIds } = taskAndEntries(positionals, usage);
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const prefix = commandPrefix(io.env);
  const store = new SqliteTaskStore({ path: env.dbPath });
  const projects = new SqliteProjectRegistry({ path: env.dbPath });
  try {
    const record = await store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    const runLog = new FsRunLog({ runsDir: env.runsDir });
    const ref = { tenantId: record.task.tenantId, taskId: id };
    const learning = await readLearningOf(runLog, ref);
    const proposal = await readProposalOf(runLog, ref);
    const project = await projects.get({
      tenantId: record.task.tenantId,
      projectId: record.task.projectId,
    });
    const host = new LocalGitProjectHost({
      worktreesDir: env.worktreesDir,
      noHooksDir: join(env.tempDir, "no-hooks"),
    });
    const entries = (proposal?.entries ?? []).filter(
      (e) => entryIds === undefined || entryIds.includes(e.id),
    );
    if (entryIds !== undefined) {
      const missing = entryIds.filter((e) => !entries.some((x) => x.id === e));
      if (missing.length > 0) throw new UsageError(`${id} has no entry ${missing.join(", ")}`);
    }
    const waiting = entries.filter((e) => WAITING_ENTRY_STATUSES.includes(e.status));
    const files = proposal
      ? await previewWaiting({ env, project, proposal, entries: waiting, runLog, ref })
      : new Map<string, EntryFile>();
    for (const e of entries) {
      if (e.status === "applied" || e.status === "reverted") {
        files.set(e.id, await appliedFile({ env, host, project, entry: e }));
      }
    }
    if (values.json) {
      io.out(
        JSON.stringify(
          {
            taskId: id,
            state: record.state,
            ...(learning ? { learning } : {}),
            entries: entries.map((e) => ({ ...e, file: files.get(e.id) ?? {} })),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    io.out(`${id}  ${record.task.projectId}  ${record.task.title}  (${record.state})`);
    io.out(learning ? `Learning: ${learning.status}: ${learning.note}` : "Learning: not run yet");
    if (learning && learning.signals.length > 0) {
      io.out(`Signals: ${learning.signals.join(", ")}`);
    }
    if (!proposal || entries.length === 0) {
      io.out("No brain entries were proposed.");
      return 0;
    }
    if (proposal.summary) io.out(`Summary: ${proposal.summary}`);
    for (const e of entries) {
      io.out("");
      io.out(`${e.id}  ${e.kind}  ${e.layer}  ${e.title}`);
      io.out(`  Status: ${e.status}${e.statusNote ? ` (${e.statusNote})` : ""}`);
      io.out(`  Level: ${e.level}: ${e.levelReason}`);
      io.out(`  Evidence: ${e.evidence.map((ev) => `${ev.kind} ${ev.ref}`).join(", ")}`);
      for (const quote of e.quotes) io.out(`  Quote: ${quote}`);
      if (e.supersedes) io.out(`  Supersedes: ${e.supersedes}`);
      if (e.applied) {
        const sha = e.applied.mergeSha ?? e.applied.commitSha;
        io.out(
          `  Applied: ${e.applied.path}${sha ? ` in ${sha.slice(0, 12)}` : ""} by ${e.applied.by} at ${e.applied.at}`,
        );
      }
      const file = files.get(e.id);
      if (file?.note) io.out(`  ${file.note}`);
      if (file?.text !== undefined) {
        const verb = WAITING_ENTRY_STATUSES.includes(e.status) ? "would be written" : "as applied";
        io.out(`  File ${file.path ?? ""} (${verb}):`);
        for (const line of file.text.replace(/\r\n?/g, "\n").trimEnd().split("\n")) {
          io.out(`    ${line}`.trimEnd());
        }
      }
    }
    io.out("");
    const pendingApproval = entries.filter((e) => e.status === "pending_approval");
    const pendingApply = entries.filter((e) => e.status === "pending_apply");
    if (pendingApproval.length > 0) {
      io.out(
        `Approve: ${prefix} brain approve ${id}  (or name entries: ${prefix} brain approve ${id} ${pendingApproval[0]?.id})`,
      );
      io.out(`Reject: ${prefix} brain reject ${id} --comments "<why>"`);
    } else if (pendingApply.length > 0) {
      io.out(`Apply: ${prefix} brain apply ${id}`);
      io.out(`Reject: ${prefix} brain reject ${id} --comments "<why>"`);
    } else if (entries.some((e) => e.status === "applied")) {
      io.out(`Undo: ${prefix} brain revert ${id}`);
    }
    return 0;
  } finally {
    await store.close();
    await projects.close();
  }
}

/** Prints the paths of an apply or a revert, by entry id. */
function printPaths(io: Io, paths: Record<string, string>): void {
  for (const [entryId, path] of Object.entries(paths)) io.out(`  ${entryId}  ${path}`);
}

/** The words for a refused apply (design section 11): the reason and how to go on. */
function refusalHint(reason: string, id: string, prefix: string, command: string): string {
  switch (reason) {
    case "dirty":
      return `Commit, stash, or discard the modified files in the product folder, then run ${prefix} brain ${command} ${id} again.`;
    case "conflict":
      return `The brain files of the default branch conflict with this change. Resolve them by hand, then run ${prefix} brain ${command} ${id} again, or reject the entries.`;
    case "busy":
      return `Another brain change of this product is being applied. Run ${prefix} brain ${command} ${id} again in a minute.`;
    default:
      return `See: ${prefix} brain show ${id}`;
  }
}

async function approveOrApply(
  argv: string[],
  io: Io,
  command: "approve" | "apply",
): Promise<number> {
  const usage =
    command === "approve"
      ? 'apptoria brain approve T-NNNN [E...] [--comments "<text>" | --comments-file <path>]'
      : "apptoria brain apply T-NNNN [E...]";
  const { values, positionals } = parse(argv, COMMENT_OPTIONS);
  const { id, entryIds } = taskAndEntries(positionals, usage);
  const comments = await commentsFrom(values);
  const prefix = commandPrefix(io.env);
  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    const proposal = await readProposalOf(app.runLog, { tenantId: env.tenantId, taskId: id });
    if (!proposal) {
      throw new UsageError(`${id} has no brain entries proposed. See: ${prefix} brain show ${id}`);
    }
    const result = await app.orchestrator.applyBrain(env.tenantId, id, {
      decidedBy: env.operator,
      ...(entryIds ? { entryIds } : {}),
      ...(comments ? { comments } : {}),
      ...(command === "apply" ? { only: "pending_apply" as const } : {}),
    });
    if (result.status === "refused") {
      io.err(`Not applied (${result.reason}): ${result.detail}`);
      io.err(refusalHint(result.reason, id, prefix, command));
      io.err("Nothing changed; the entries still wait.");
      return EXIT.blocked;
    }
    if (result.status === "nothing") {
      const what = command === "apply" ? "waits to be applied" : "waits for your approval";
      io.out(`Nothing of ${id} ${what}.`);
      if (result.paths && Object.keys(result.paths).length > 0) {
        io.out("Already in the brain:");
        printPaths(io, result.paths);
      }
      return 0;
    }
    if (result.mergeSha) {
      const project = await app.projects.get({
        tenantId: env.tenantId,
        projectId: record.task.projectId,
      });
      const base = project
        ? (await app.host.inspect(project).catch(() => undefined))?.defaultBranch
        : undefined;
      io.out(
        `Applied the brain entries of ${id} to ${base ?? "the default branch"} of ${record.task.projectId} (${result.mergeSha.slice(0, 12)}):`,
      );
    } else {
      io.out(`Recorded the brain entries of ${id} in the factory's learned folder:`);
    }
    printPaths(io, result.paths);
    io.out("Nothing was pushed.");
    return 0;
  } finally {
    await app.close();
  }
}

async function rejectCommand(argv: string[], io: Io): Promise<number> {
  const usage = 'apptoria brain reject T-NNNN [E...] --comments "<text>" | --comments-file <path>';
  const { values, positionals } = parse(argv, COMMENT_OPTIONS);
  const { id, entryIds } = taskAndEntries(positionals, usage);
  const comments = await commentsFrom(values);
  if (comments === undefined) throw new UsageError(`Missing the comments: ${usage}`);
  if (!comments) throw new UsageError("Rejecting needs comments (the text or the file is empty)");
  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    const ids = await app.orchestrator.rejectBrain(env.tenantId, id, {
      decidedBy: env.operator,
      comments,
      ...(entryIds ? { entryIds } : {}),
    });
    if (ids.length === 0) {
      io.out(`Nothing of ${id} waits for you; nothing was rejected.`);
      return 0;
    }
    io.out(`Rejected ${ids.join(", ")} of ${id}. Nothing was written to the brain.`);
    return 0;
  } finally {
    await app.close();
  }
}

async function revertCommand(argv: string[], io: Io): Promise<number> {
  const usage = 'apptoria brain revert T-NNNN [E...] [--comments "<text>"]';
  const { values, positionals } = parse(argv, COMMENT_OPTIONS);
  const { id, entryIds } = taskAndEntries(positionals, usage);
  const comments = await commentsFrom(values);
  const prefix = commandPrefix(io.env);
  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    const proposal = await readProposalOf(app.runLog, { tenantId: env.tenantId, taskId: id });
    if (!proposal) {
      throw new UsageError(`${id} has no brain entries proposed. See: ${prefix} brain show ${id}`);
    }
    const result = await app.orchestrator.revertBrain(env.tenantId, id, {
      decidedBy: env.operator,
      ...(entryIds ? { entryIds } : {}),
      ...(comments ? { comments } : {}),
    });
    if (result.status === "nothing") {
      io.out(`Nothing of ${id} is applied; nothing was reverted.`);
      return 0;
    }
    if (result.status === "reverted") {
      io.out(
        result.mergeSha
          ? `Reverted brain entries of ${id} (${result.mergeSha.slice(0, 12)}):`
          : `Reverted brain entries of ${id}:`,
      );
      printPaths(io, result.paths);
      io.out("Nothing was pushed.");
    } else {
      io.err(`Not reverted (${result.reason}): ${result.detail}`);
      if (result.reason !== "changed") io.err(refusalHint(result.reason, id, prefix, "revert"));
    }
    for (const r of result.refused) {
      io.err(`${r.entryId} left as it is: ${r.path}: ${r.detail}`);
      io.err("  To look and undo it by hand:");
      for (const command of r.commands) io.err(`    ${command}`);
    }
    return result.status === "refused" || result.refused.length > 0 ? EXIT.blocked : 0;
  } finally {
    await app.close();
  }
}

async function learnCommand(argv: string[], io: Io): Promise<number> {
  const usage = "apptoria brain learn T-NNNN [--add-budget <usd>]";
  const { values, positionals } = parse(argv, { "add-budget": { type: "string" } });
  const id = requireTaskId(positionals, usage);
  let addBudgetUsd: number | undefined;
  if (values["add-budget"] !== undefined) {
    addBudgetUsd = Number(values["add-budget"]);
    if (!Number.isFinite(addBudgetUsd) || addBudgetUsd <= 0) {
      throw new UsageError(`--add-budget must be a positive number of USD\n${usage}`);
    }
  }
  const prefix = commandPrefix(io.env);
  const { env, app } = await setup(io, false);
  try {
    const record = await app.store.get(env.tenantId, id);
    if (!record) throw new UsageError(`Task ${id} not found`);
    if (record.state !== "done") {
      throw new UsageError(
        `${id} is not done (state ${record.state}); only a done task can learn again`,
      );
    }
    let learning: Learning;
    try {
      learning = await app.orchestrator.learn(env.tenantId, id, {
        by: env.operator,
        ...(addBudgetUsd !== undefined ? { addBudgetUsd } : {}),
      });
    } catch (error) {
      if (!(error instanceof LearnRefusedError)) throw error;
      io.err(`Not learned: ${error.message}`);
      io.err(
        error.reason === "budget"
          ? `Run: ${prefix} brain learn ${id} --add-budget <usd>`
          : `Run: ${prefix} brain learn ${id} after midnight, or raise limits.dailyBudgetUsd (or APPTORIA_DAILY_BUDGET_USD)`,
      );
      return EXIT.blocked;
    }
    io.out(
      `${id}: ${learning.status}: ${learning.note.replaceAll("apptoria brain", `${prefix} brain`)}`,
    );
    return learning.status === "failed" ? EXIT.blocked : 0;
  } finally {
    await app.close();
  }
}

async function promoteCommand(argv: string[], io: Io): Promise<number> {
  const usage = "apptoria brain promote <brain/lessons/name.md>";
  const { positionals } = parse(argv, {});
  const raw = positionals[0];
  if (raw === undefined || positionals.length > 1) throw new UsageError(`Usage: ${usage}`);
  const path = raw.replaceAll("\\", "/");
  if (!isLessonPath(path) || path.split("/").some((p) => p === "..")) {
    throw new UsageError(
      `Only a learned lesson can be promoted: brain/lessons/<name>.md\n${usage}`,
    );
  }
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const learnedFile = join(env.home, "learned", ...path.split("/"));
  if (!existsSync(learnedFile)) {
    throw new UsageError(
      `${path} is not in the learned folder (${join(env.home, "learned", "brain")}). See: ${commandPrefix(io.env)} brain list --all`,
    );
  }
  io.out(`${path} (from ${learnedFile}):`);
  for (const line of (await readFile(learnedFile, "utf8"))
    .replace(/\r\n?/g, "\n")
    .trimEnd()
    .split("\n")) {
    io.out(`  ${line}`.trimEnd());
  }
  io.out("");
  io.out("To move it into the tracked brain of the factory, through a normal pull request:");
  for (const command of brainPromoteCommands({
    path,
    learnedFile,
    factoryRoot: io.factoryRoot,
    windows: process.platform === "win32",
  })) {
    io.out(`  ${command}`);
  }
  io.out("Then commit it, push the branch, and open a pull request. Nothing was written.");
  return 0;
}

/** `apptoria brain <subcommand>`. */
export async function brainCommand(argv: string[], io: Io): Promise<number> {
  const [sub, ...rest] = argv;
  switch (sub) {
    case "list":
      return listCommand(rest, io);
    case "show":
      return showCommand(rest, io);
    case "approve":
      return approveOrApply(rest, io, "approve");
    case "apply":
      return approveOrApply(rest, io, "apply");
    case "reject":
      return rejectCommand(rest, io);
    case "revert":
      return revertCommand(rest, io);
    case "learn":
      return learnCommand(rest, io);
    case "promote":
      return promoteCommand(rest, io);
    default:
      throw new UsageError(USAGE);
  }
}
