import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FsRunLog, SqliteFailureStore, SqliteTaskStore } from "@apptoria/adapters";
import {
  classifyFailureRecord,
  FAILURE_CLASSES,
  type FailureClass,
  type FailureRecord,
  FailureRecordSchema,
  learningSettings,
  loadRuntimeEnv,
  type RuntimeEnv,
  type StoredFailureRecord,
} from "@apptoria/core";
import { FAILURES_FILE, failureHistory, withRecheckedCode } from "@apptoria/orchestrator";
import { commandPrefix } from "./hints.js";
import type { Io } from "./io.js";
import { loadFactoryConfig } from "./load-config.js";
import { parse, UsageError } from "./task-command.js";

/**
 * `apptoria failures [--class defect|guidance|environment|none|factory_defect|all] [--project <id>] [--since
 * <date>] [--json] [--report] [--rebuild]` (milestone 5 design 5.3 and section 11): failure
 * records grouped by signature, defects by default. The class is computed again on read (rules
 * D8, D9, and G5 depend on what happened since). Nothing is sent anywhere.
 */

const USAGE =
  "Usage: apptoria failures [--class defect|guidance|environment|none|factory_defect|all] [--project <id>] [--since <YYYY-MM-DD>] [--json] [--report] [--rebuild]";

/** Records of one signature. */
export type FailureGroup = {
  signature: string;
  class: FailureClass;
  rule: string;
  count: number;
  tasks: string[];
  projects: string[];
  step?: string;
  machine?: string;
  kind: FailureRecord["kind"];
  denied: { tool: string; ruleId: string; count: number }[];
  summary: string;
  firstAt: string;
  lastAt: string;
  /** Milestone 8 item 34: what the records' failed steps cost, when known. */
  costUsd: number;
};

/** Groups records (newest first) by signature; each group takes the class of its newest record. */
export function groupFailures(
  records: readonly (FailureRecord & { class: FailureClass; classRule: string })[],
): FailureGroup[] {
  const groups = new Map<string, FailureGroup>();
  for (const r of records) {
    let g = groups.get(r.signature);
    if (!g) {
      g = {
        signature: r.signature,
        class: r.class,
        rule: r.classRule,
        count: 0,
        tasks: [],
        projects: [],
        ...(r.step !== undefined ? { step: r.step } : {}),
        ...(r.machine !== undefined ? { machine: r.machine } : {}),
        kind: r.kind,
        denied: [],
        summary: r.summary,
        firstAt: r.at,
        lastAt: r.at,
        costUsd: 0,
      };
      groups.set(r.signature, g);
    }
    g.count += 1;
    g.costUsd += r.costUsd ?? 0;
    if (!g.tasks.includes(r.taskId)) g.tasks.push(r.taskId);
    if (!g.projects.includes(r.projectId)) g.projects.push(r.projectId);
    if (r.at < g.firstAt) g.firstAt = r.at;
    if (r.at > g.lastAt) g.lastAt = r.at;
    for (const d of r.denied) {
      const same = g.denied.find((x) => x.tool === d.tool && x.ruleId === d.ruleId);
      if (same) same.count += d.count;
      else g.denied.push({ ...d });
    }
  }
  for (const g of groups.values()) g.tasks.sort();
  // Milestone 8 item 34: grouped by class, factory defects first.
  const order: readonly FailureClass[] = [
    "factory_defect",
    "defect",
    "guidance",
    "environment",
    "none",
  ];
  const first = (g: FailureGroup) => order.indexOf(g.class);
  return [...groups.values()].sort(
    (a, b) => first(a) - first(b) || b.count - a.count || (a.lastAt < b.lastAt ? 1 : -1),
  );
}

/** The lines of one group, for the terminal and the report. */
export function renderGroup(g: FailureGroup): string[] {
  const where = g.step ? `step ${g.step}${g.machine ? ` (${g.machine})` : ""}` : g.kind;
  const lines = [
    `${g.signature}  ${g.class} ${g.rule}  ${g.count} record${g.count === 1 ? "" : "s"} in ${g.tasks.length} task${g.tasks.length === 1 ? "" : "s"}  ${where}`,
    `  Tasks: ${g.tasks.join(", ")}  (${g.projects.join(", ")})`,
  ];
  if (g.costUsd > 0) lines.push(`  Cost: $${g.costUsd.toFixed(2)}`);
  if (g.denied.length > 0) {
    lines.push(
      `  Denied tools: ${g.denied.map((d) => `${d.tool} x${d.count} (${d.ruleId})`).join(", ")}`,
    );
  }
  lines.push(`  ${g.summary}`);
  return lines;
}

/** Rescans every task's `failures.jsonl` into the failure store. Returns the records read. */
export async function rebuildFailures(env: RuntimeEnv, store: SqliteFailureStore): Promise<number> {
  const tasks = new SqliteTaskStore({ path: env.dbPath });
  const runLog = new FsRunLog({ runsDir: env.runsDir });
  try {
    let count = 0;
    for (const { task } of await tasks.list(env.tenantId)) {
      const text =
        (await runLog
          .readText({ tenantId: task.tenantId, taskId: task.id }, FAILURES_FILE)
          .catch(() => undefined)) ?? "";
      const records: FailureRecord[] = [];
      for (const line of text.split("\n")) {
        if (!line.trim()) continue;
        try {
          const parsed = FailureRecordSchema.safeParse(JSON.parse(line));
          if (parsed.success) records.push(parsed.data);
        } catch {
          // A torn line is skipped.
        }
      }
      if (records.length > 0) await store.record(records);
      count += records.length;
    }
    return count;
  } finally {
    await tasks.close();
  }
}

/** Every record of the filter with its class computed again from the store's history. */
async function classified(
  store: SqliteFailureStore,
  tenantId: string,
  filter: { projectId?: string; since?: string },
  defectRepeatTasks: number,
): Promise<StoredFailureRecord[]> {
  const records = await store.list(tenantId, filter);
  const out: StoredFailureRecord[] = [];
  for (const r of records) {
    const history = await failureHistory(store, r, { stored: true });
    // Milestone 8 item 34: a refusal the current tool rules allow is a factory defect.
    const c = classifyFailureRecord(withRecheckedCode(r), history, { defectRepeatTasks });
    out.push({ ...r, class: c.class, classRule: c.rule });
  }
  return out;
}

/** Defect signatures whose first record is at or after `since` (the `status` header). */
export async function newDefectCount(env: RuntimeEnv, since: Date): Promise<number> {
  if (!existsSync(env.dbPath)) return 0;
  const store = new SqliteFailureStore({ path: env.dbPath });
  try {
    const defects = await store.list(env.tenantId, { class: "defect" });
    return groupFailures(defects).filter((g) => g.firstAt >= since.toISOString()).length;
  } catch {
    return 0;
  } finally {
    await store.close();
  }
}

const localDate = (date: Date) => {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
};

/** The Markdown file of `--report` (design 5.3). */
export function renderDefectReport(groups: readonly FailureGroup[], date: string): string {
  const lines = [`# Factory defects, ${date}`, ""];
  if (groups.length === 0) {
    lines.push("No defects were recorded.");
    return `${lines.join("\n")}\n`;
  }
  lines.push(
    "Each signature groups repeats of the same failure. These are the factory's own wiring problems, to be fixed in code; they are never turned into brain entries.",
    "",
  );
  for (const g of groups) {
    lines.push(`## ${g.signature}`, "");
    lines.push(`- Rule: ${g.rule}`);
    lines.push(`- Records: ${g.count}`);
    lines.push(`- Tasks: ${g.tasks.join(", ")}`);
    lines.push(`- Products: ${g.projects.join(", ")}`);
    if (g.step) lines.push(`- Step: ${g.step}${g.machine ? ` (machine ${g.machine})` : ""}`);
    lines.push(`- Kind: ${g.kind}`);
    if (g.denied.length > 0) {
      lines.push(
        `- Denied tools: ${g.denied.map((d) => `${d.tool} x${d.count} (rule ${d.ruleId})`).join(", ")}`,
      );
    }
    lines.push(`- First seen: ${g.firstAt}; last seen: ${g.lastAt}`);
    lines.push(`- Summary: ${g.summary}`, "");
  }
  return `${lines.join("\n").trimEnd()}\n`;
}

export async function failuresCommand(argv: string[], io: Io): Promise<number> {
  const { values, positionals } = parse(argv, {
    class: { type: "string" },
    project: { type: "string" },
    since: { type: "string" },
    json: { type: "boolean" },
    report: { type: "boolean" },
    rebuild: { type: "boolean" },
  });
  if (positionals.length > 0) throw new UsageError(USAGE);
  const wanted = values.class ?? "defect";
  if (wanted !== "all" && !(FAILURE_CLASSES as readonly string[]).includes(wanted)) {
    throw new UsageError(`--class must be one of: ${FAILURE_CLASSES.join(", ")}, all\n${USAGE}`);
  }
  let since: string | undefined;
  if (values.since !== undefined) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(values.since) || Number.isNaN(Date.parse(values.since))) {
      throw new UsageError(`--since must be a date (YYYY-MM-DD)\n${USAGE}`);
    }
    const [y, m, d] = values.since.split("-").map(Number) as [number, number, number];
    since = new Date(y, m - 1, d).toISOString();
  }
  const env = loadRuntimeEnv(io.env, io.homeDir, io.factoryRoot);
  const config = await loadFactoryConfig(env.configPath).catch(() => undefined);
  const settings = learningSettings(config);
  const store = new SqliteFailureStore({ path: env.dbPath });
  try {
    if (values.rebuild) {
      const n = await rebuildFailures(env, store);
      if (!values.json) io.out(`Rebuilt the failure index from the run folders: ${n} records.`);
    }
    const records = await classified(
      store,
      env.tenantId,
      {
        ...(values.project !== undefined ? { projectId: values.project } : {}),
        ...(since !== undefined ? { since } : {}),
      },
      settings.defectRepeatTasks,
    );
    const counts = Object.fromEntries(FAILURE_CLASSES.map((c) => [c, 0])) as Record<
      FailureClass,
      number
    >;
    for (const r of records) counts[r.class] += 1;
    const factory = records.filter((r) => r.class === "factory_defect");
    const factoryCost = factory.reduce((sum, r) => sum + (r.costUsd ?? 0), 0);
    const shown = records.filter((r) => wanted === "all" || r.class === wanted);
    const groups = groupFailures(shown);
    let reportPath: string | undefined;
    if (values.report) {
      const now = new Date();
      const defects = groupFailures(records.filter((r) => r.class === "defect"));
      const dir = join(env.home, "reports");
      await mkdir(dir, { recursive: true });
      reportPath = join(dir, `defects-${localDate(now)}.md`);
      await writeFile(reportPath, renderDefectReport(defects, localDate(now)), "utf8");
    }
    if (values.json) {
      io.out(
        JSON.stringify(
          {
            class: wanted,
            groups,
            counts,
            factoryDefects: { count: factory.length, costUsd: Number(factoryCost.toFixed(4)) },
            ...(reportPath ? { report: reportPath } : {}),
          },
          null,
          2,
        ),
      );
      return 0;
    }
    // Milestone 8 item 34: the factory defect count and cost come first.
    io.out(
      `Factory defects: ${factory.length} record${factory.length === 1 ? "" : "s"}, $${factoryCost.toFixed(2)}`,
    );
    if (groups.length === 0) {
      io.out(
        wanted === "all"
          ? "No failure records."
          : `No ${wanted === "defect" ? "defects" : `${wanted} records`}.`,
      );
    }
    for (const g of groups) {
      for (const line of renderGroup(g)) io.out(line);
    }
    io.out(`Records by class: ${FAILURE_CLASSES.map((c) => `${c} ${counts[c]}`).join(", ")}`);
    if (reportPath) io.out(`Report written: ${reportPath}`);
    else if (wanted === "defect" && groups.length > 0) {
      io.out(`Write them to a file for a factory task: ${commandPrefix(io.env)} failures --report`);
    }
    return 0;
  } finally {
    await store.close();
  }
}
