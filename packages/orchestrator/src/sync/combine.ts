import {
  combineMarkdownSections,
  combinePackageJson,
  onlyAddedLines,
  type Project,
  type SharedFileRule,
  type SyncRecord,
} from "@apptoria/core";
import type { Ctx } from "../context.js";
import { paths } from "../handlers/paths.js";

/** The result of one shared file of a sync (design 7.1). */
export type CombinedFile = SyncRecord["shared"][number] & {
  /** The text to write and stage; undefined for a refusal. */
  text?: string;
};

/**
 * Computes each common shared file from its three versions, read as blobs at `B`, `R`, and `M`
 * (milestone 7 design 7.1), so git's own merge result and line-ending conversion do not matter:
 * `package_json` combined by keys (7.2), `lockfile` taken from `M` to be regenerated (7.3),
 * `append_lines` combined when both sides only added lines (7.4), `markdown_sections` as the
 * union of the sections by heading (milestone 8 item 11). Writes `combine.json`. Nothing
 * is written to the worktree here; the caller stages the texts.
 */
export async function combineSharedFiles(
  ctx: Ctx,
  input: {
    project: Project;
    round: number;
    base: string;
    ours: string;
    theirs: string;
    rules: readonly SharedFileRule[];
  },
): Promise<CombinedFile[]> {
  const { host } = ctx.d;
  const { project } = input;
  const out: CombinedFile[] = [];
  for (const rule of input.rules) {
    const at = (sha: string) => host.readFileAt(project, sha, rule.path);
    const [base, ours, theirs] = await Promise.all([
      at(input.base),
      at(input.ours),
      at(input.theirs),
    ]);
    if (rule.rule === "lockfile") {
      // Never merged: the default branch's version, regenerated after the merge.
      const text = theirs ?? ours;
      out.push({
        path: rule.path,
        rule: "lockfile",
        result: "regenerated",
        ...(text !== undefined ? { text } : {}),
      });
      continue;
    }
    if (ours === undefined || theirs === undefined) {
      out.push({
        path: rule.path,
        rule: rule.rule,
        result: "refused",
        detail: `${rule.path} was deleted on ${ours === undefined ? "this change" : "the default branch"}`,
      });
      continue;
    }
    if (rule.rule === "package_json") {
      const combined = combinePackageJson({ base, ours, theirs });
      if (!combined.ok) {
        out.push({
          path: rule.path,
          rule: "package_json",
          result: "refused",
          detail: combined.detail,
        });
        continue;
      }
      const bySection = new Map<string, string[]>();
      for (const a of combined.added) {
        bySection.set(a.section, [...(bySection.get(a.section) ?? []), a.key]);
      }
      const added = [...bySection].map(([section, keys]) => `${section}: ${keys.join(", ")}`);
      out.push({
        path: rule.path,
        rule: "package_json",
        result: "combined",
        ...(added.length > 0 ? { detail: clip(`added ${added.join("; ")}`) } : {}),
        text: combined.text,
      });
      continue;
    }
    if (rule.rule === "markdown_sections") {
      // Milestone 8 item 11: the union of the sections by heading.
      const combined = combineMarkdownSections({ base, ours, theirs });
      out.push(
        combined.ok
          ? { path: rule.path, rule: rule.rule, result: "combined", text: combined.text }
          : { path: rule.path, rule: rule.rule, result: "refused", detail: clip(combined.detail) },
      );
      continue;
    }
    if (!onlyAddedLines(base, ours) || !onlyAddedLines(base, theirs)) {
      const who = !onlyAddedLines(base, ours) ? "this change" : "the default branch";
      out.push({
        path: rule.path,
        rule: "append_lines",
        result: "refused",
        detail: `${who} changed or removed lines of ${rule.path}, not only added lines`,
      });
      continue;
    }
    const text = await host.unionMerge({ base: base ?? "", ours, theirs });
    out.push({ path: rule.path, rule: "append_lines", result: "combined", text });
  }
  await ctx.d.runLog.writeJson(
    ctx.ref,
    paths.syncCombine(input.round),
    {
      schemaVersion: 1,
      taskId: ctx.task.id,
      round: input.round,
      files: out.map(({ text: _text, ...rest }) => rest),
    },
    "internal",
  );
  return out;
}

function clip(text: string): string {
  return text.length > 500 ? `${text.slice(0, 497)}...` : text;
}
